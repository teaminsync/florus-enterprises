'use server';

import { redirect } from 'next/navigation';
import { createAdminClient } from '@/utils/supabase/admin';
import { calculateTradePrice, calculateGstAmount } from '@/utils/pricing';
import { requireTradeAccountReady } from '@/utils/auth/require-trade-account-ready';
import { sendEmail } from '@/utils/email/send';
import { orderSubmittedCustomerEmail, orderSubmittedAdminEmail } from '@/utils/email/templates';
import { ADMIN_EMAILS } from '@/utils/email/admin-recipients';
import { isOnlinePaymentEnabled } from '@/utils/razorpay/is-online-payment-enabled';
import { poKindFromExtension, buildPoStoragePath, PO_MAX_BYTES } from '@/utils/orders/po-file';
import { verifyUploadedPo } from '@/utils/orders/verify-uploaded-po';

/**
 * Create a signed upload URL for the PO file
 */
export async function createPoUploadAction(input: {
  fileName: string;
  extension: string;
  size: number;
}) {
  // Gate: requireTradeAccountReady FIRST
  const authCheck = await requireTradeAccountReady();
  if (!authCheck.success) {
    return authCheck;
  }

  const { fileName, extension, size } = input;

  // Validate inputs
  if (typeof fileName !== 'string' || fileName.length < 1 || fileName.length > 255) {
    return { success: false, error: 'Invalid file name' };
  }

  const kind = poKindFromExtension(extension);
  if (!kind) {
    return { success: false, error: 'Please upload a PDF, JPG, or PNG file.' };
  }

  if (!Number.isInteger(size) || size < 1 || size > PO_MAX_BYTES) {
    return { success: false, error: 'File size must be less than 10MB' };
  }

  // Build storage path
  const path = buildPoStoragePath(authCheck.userId, fileName, kind);

  // Create signed upload URL (no upsert)
  const adminClient = createAdminClient();
  const { data, error } = await adminClient.storage
    .from('po-uploads')
    .createSignedUploadUrl(path);

  if (error || !data) {
    console.error('Failed to create signed upload URL:', {
      userId: authCheck.userId,
      error,
    });
    return {
      success: false,
      error: 'We could not start the upload. Please try again.',
    };
  }

  return {
    success: true,
    path: data.path,
    token: data.token,
    contentType: kind.contentType,
  };
}

/**
 * Verify the uploaded PO file
 */
export async function verifyPoUploadAction(input: { path: string }) {
  // Gate: requireTradeAccountReady FIRST
  const authCheck = await requireTradeAccountReady();
  if (!authCheck.success) {
    return authCheck;
  }

  const result = await verifyUploadedPo({
    userId: authCheck.userId,
    path: input.path,
  });

  if (!result.success) {
    return { success: false, error: result.error };
  }

  return { success: true };
}

export async function submitOrderAction(formData: FormData) {
  const userId = formData.get('userId') as string;
  const poStoragePath = formData.get('poStoragePath') as string;
  const poOriginalFilename = formData.get('poOriginalFilename') as string;
  const paymentMethod = (formData.get('paymentMethod') as string) || 'cod';
  const razorpayOrderId = formData.get('razorpayOrderId') as string | null;
  const razorpayPaymentId = formData.get('razorpayPaymentId') as string | null;
  const razorpaySignature = formData.get('razorpaySignature') as string | null;

  if (!userId || !poStoragePath || !poOriginalFilename) {
    return { success: false, error: 'Missing required data' };
  }

  // Validate payment method
  if (paymentMethod !== 'cod' && paymentMethod !== 'online') {
    return { success: false, error: 'Invalid payment method' };
  }

  // Check if online payment is available when requested
  if (paymentMethod === 'online' && !isOnlinePaymentEnabled()) {
    return { success: false, error: 'Online payment is currently unavailable.' };
  }

  // Check trade account is authenticated and password is set
  const authCheck = await requireTradeAccountReady();
  if (!authCheck.success) {
    return authCheck;
  }

  if (authCheck.userId !== userId) {
    return { success: false, error: 'Authentication error' };
  }

  // Verify the uploaded PO (authoritative check)
  const poCheck = await verifyUploadedPo({ userId, path: poStoragePath });

  if (!poCheck.success) {
    if (paymentMethod === 'online') {
      console.error('PO verification failed after payment method selected', {
        userId,
        paymentMethod,
        path: poStoragePath,
        error: poCheck.error,
      });
      return {
        success: false,
        error: 'We could not accept the purchase order file. If your payment was taken, please contact support and our team will review it.',
      };
    }
    return { success: false, error: poCheck.error };
  }

  // If online payment, verify signature BEFORE proceeding
  if (paymentMethod === 'online') {
    if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
      return { success: false, error: 'Missing payment verification data' };
    }

    // Verify Razorpay signature using constant-time comparison
    const crypto = await import('crypto');
    const expectedSignature = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET!)
      .update(`${razorpayOrderId}|${razorpayPaymentId}`)
      .digest('hex');

    // Use timingSafeEqual to prevent timing attacks
    const expectedBuffer = Buffer.from(expectedSignature, 'hex');
    const receivedBuffer = Buffer.from(razorpaySignature, 'hex');

    if (
      expectedBuffer.length !== receivedBuffer.length ||
      !crypto.timingSafeEqual(expectedBuffer, receivedBuffer)
    ) {
      console.error('SECURITY: Razorpay signature verification failed', {
        razorpayOrderId,
        razorpayPaymentId,
        userId,
      });
      return {
        success: false,
        error: 'Payment verification failed. Please contact support immediately.',
      };
    }
  }

  const adminClient = createAdminClient();

  // Import the shared cart calculation helper
  const { calculateCartTotal } = await import('@/utils/orders/calculate-cart-total');

  // Calculate cart total server-side (NEVER trust client amounts)
  const cartResult = await calculateCartTotal(userId);
  
  if (!cartResult.success) {
    return { success: false, error: cartResult.error };
  }

  const { totals, cartItems } = cartResult;
  const { subtotalExGst, gstAmount, totalInclGst, orderItems } = totals;

  // If online payment, verify payment details with Razorpay BEFORE creating order
  if (paymentMethod === 'online') {
    const { verifyRazorpayPayment } = await import('@/utils/razorpay/verify-payment');
    
    const verificationResult = await verifyRazorpayPayment({
      razorpayPaymentId: razorpayPaymentId!,
      razorpayOrderId: razorpayOrderId!,
      expectedAmountPaise: Math.round(totalInclGst * 100),
      userId,
    });

    if (!verificationResult.success) {
      console.error('SECURITY: Payment verification failed', {
        razorpayOrderId,
        razorpayPaymentId,
        userId,
        error: verificationResult.error,
      });
      return {
        success: false,
        error: verificationResult.error,
      };
    }
  }

  // Clean the filename (remove control characters, limit length)
  let cleanedFilename = poOriginalFilename.replace(/[\u0000-\u001f\u007f]/g, '');
  cleanedFilename = cleanedFilename.slice(0, 200);
  
  // If empty after cleaning, use last path segment
  if (cleanedFilename.length === 0) {
    const segments = poStoragePath.split('/');
    cleanedFilename = segments[segments.length - 1] || 'purchase-order';
  }

  let orderId: string | null = null;

  try {
    // Create order record
    const orderData: any = {
      user_id: userId,
      status: 'pending_verification',
      po_storage_path: poStoragePath,
      po_original_filename: cleanedFilename,
      subtotal_ex_gst: subtotalExGst,
      gst_amount: gstAmount,
      total_incl_gst: totalInclGst,
      payment_method: paymentMethod,
    };

    // Add Razorpay fields if online payment
    if (paymentMethod === 'online') {
      orderData.razorpay_order_id = razorpayOrderId;
      orderData.razorpay_payment_id = razorpayPaymentId;
      orderData.payment_status = 'captured';
    }

    const { data: order, error: orderError } = await adminClient
      .from('orders')
      .insert(orderData)
      .select('id')
      .single();

    if (orderError || !order) {
      console.error('Failed to create order:', orderError);
      
      // Check for unique constraint violation (duplicate payment ID)
      if (orderError?.code === '23505') {
        // Delete the uploaded PO file since order creation failed
        await adminClient.storage.from('po-uploads').remove([poStoragePath]);
        
        return {
          success: false,
          error: 'This payment has already been used for another order. Please contact support if you believe this is an error.',
        };
      }
      
      // Best-effort cleanup for other errors
      const { error: removeError } = await adminClient.storage
        .from('po-uploads')
        .remove([poStoragePath]);
      if (removeError) {
        console.error('Failed to clean up PO file after order insert failure:', removeError);
      }
      
      // Orphaned file - log for manual cleanup
      console.error(`Orphaned PO file at: ${poStoragePath}`);
      return {
        success: false,
        error: 'Failed to create order. The uploaded file may need manual cleanup.',
      };
    }

    orderId = order.id;

    // Create order items
    const orderItemsWithOrderId = orderItems.map((item) => ({
      order_id: orderId,
      ...item,
    }));

    const { error: itemsError } = await adminClient
      .from('order_items')
      .insert(orderItemsWithOrderId);

    if (itemsError) {
      console.error('Failed to create order items:', itemsError);
      return {
        success: false,
        error: 'Failed to create order items. Order created but incomplete.',
      };
    }

    // Create initial status history entry
    const { error: historyError } = await adminClient
      .from('order_status_history')
      .insert({
        order_id: orderId,
        status: 'pending_verification',
        note: 'Order submitted',
        changed_by: userId,
      });

    if (historyError) {
      console.error('Failed to create status history:', historyError);
      // Non-fatal - order still created successfully
    }

    // Clear the user's cart
    const { error: clearCartError } = await adminClient
      .from('cart_items')
      .delete()
      .eq('user_id', userId);

    if (clearCartError) {
      console.error('Failed to clear cart:', clearCartError);
      // Non-fatal - order created successfully, cart just not cleared
    }

    // Send confirmation emails
    // Fetch user info for emails
    const { data: userAuth } = await adminClient.auth.admin.getUserById(userId);
    const { data: userProfile } = await adminClient
      .from('profiles')
      .select('full_name')
      .eq('id', userId)
      .single();

    if (userAuth?.user?.email && userProfile && orderId) {
      // Send to customer
      const customerEmailTemplate = orderSubmittedCustomerEmail(
        userProfile.full_name,
        orderId,
        totalInclGst
      );
      await sendEmail({
        to: userAuth.user.email,
        subject: customerEmailTemplate.subject,
        html: customerEmailTemplate.html,
      }).catch((err) => {
        console.error('Failed to send customer order confirmation:', err);
      });

      // Send to admins
      const adminEmailTemplate = orderSubmittedAdminEmail(
        userProfile.full_name,
        orderId,
        totalInclGst
      );
      await sendEmail({
        to: ADMIN_EMAILS,
        subject: adminEmailTemplate.subject,
        html: adminEmailTemplate.html,
      }).catch((err) => {
        console.error('Failed to send admin order notification:', err);
      });
    }

    return {
      success: true,
      orderId,
    };
  } catch (error) {
    console.error('Unexpected error during order submission:', error);
    return {
      success: false,
      error: 'An unexpected error occurred. Please contact support if the issue persists.',
    };
  }
}

/**
 * Create a Razorpay Order for online payment.
 * Returns the razorpay_order_id, amount in paise, and key_id for client-side checkout.
 */
export async function createRazorpayOrderAction() {
  // Gate: check if online payment is enabled FIRST
  if (!isOnlinePaymentEnabled()) {
    return { success: false, error: 'Online payment is currently unavailable.' };
  }

  // Check trade account is authenticated and password is set
  const authCheck = await requireTradeAccountReady();
  if (!authCheck.success) {
    return authCheck;
  }

  const userId = authCheck.userId;

  // Import here to avoid circular dependency issues
  const { calculateCartTotal } = await import('@/utils/orders/calculate-cart-total');

  // Calculate cart total server-side (NEVER trust client amounts)
  const cartResult = await calculateCartTotal(userId);
  
  if (!cartResult.success) {
    return { success: false, error: cartResult.error };
  }

  const { totals } = cartResult;

  try {
    // Import Razorpay client
    const { razorpayClient } = await import('@/utils/razorpay/client');

    // Create Razorpay Order (amount must be in paise)
    const amountInPaise = Math.round(totals.totalInclGst * 100);
    
    const razorpayOrder = await razorpayClient.orders.create({
      amount: amountInPaise,
      currency: 'INR',
      notes: {
        userId,
      },
    });

    // Return order details for client-side Razorpay checkout
    return {
      success: true,
      razorpayOrderId: razorpayOrder.id,
      amountInPaise,
      keyId: process.env.RAZORPAY_KEY_ID!,
    };
  } catch (error) {
    console.error('Failed to create Razorpay order:', error);
    return {
      success: false,
      error: 'Failed to initiate payment. Please try again or contact support.',
    };
  }
}

