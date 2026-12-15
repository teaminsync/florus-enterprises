/**
 * Server-side verification of uploaded PO files
 * 
 * Downloads and validates the actual file contents from Storage.
 * Deletes invalid files to prevent orphans.
 */

import { createAdminClient } from '@/utils/supabase/admin';
import {
  PO_MAX_BYTES,
  isValidPoStoragePath,
  detectPoFileKind,
} from './po-file';

export async function verifyUploadedPo(params: {
  userId: string;
  path: string;
}): Promise<
  | { success: true; extension: 'pdf' | 'jpg' | 'png'; sizeBytes: number }
  | { success: false; error: string }
> {
  const { userId, path } = params;

  // 1. Validate path structure
  const pathCheck = isValidPoStoragePath(userId, path);
  if (!pathCheck.ok) {
    return {
      success: false,
      error: 'The uploaded purchase order could not be found. Please upload it again.',
    };
  }

  // 2. Download the file
  const adminClient = createAdminClient();
  const { data: blob, error: downloadError } = await adminClient.storage
    .from('po-uploads')
    .download(path);

  if (downloadError || !blob) {
    console.error('Failed to download PO for verification:', {
      userId,
      path,
      error: downloadError,
    });
    return {
      success: false,
      error: 'The uploaded purchase order could not be found. Please upload it again.',
    };
  }

  // 3. Check size
  const size = blob.size;
  if (size === 0 || size > PO_MAX_BYTES) {
    // Delete the invalid file
    const { error: removeError } = await adminClient.storage
      .from('po-uploads')
      .remove([path]);

    if (removeError) {
      console.error('Failed to delete invalid PO (size check):', {
        userId,
        path,
        size,
        error: removeError,
      });
    }

    return {
      success: false,
      error: 'The uploaded file is empty or larger than 10 MB. Please choose another file.',
    };
  }

  // 4. Verify magic bytes match the path extension
  let bytes: Uint8Array;
  try {
    const buffer = await blob.slice(0, 8).arrayBuffer();
    bytes = new Uint8Array(buffer);
  } catch (error) {
    console.error('Failed to read PO bytes for verification:', {
      userId,
      path,
      error,
    });
    return {
      success: false,
      error: 'Please upload a PDF, JPG, or PNG file.',
    };
  }

  const kind = detectPoFileKind(bytes);
  if (!kind || kind.extension !== pathCheck.extension) {
    // Delete the invalid file
    const { error: removeError } = await adminClient.storage
      .from('po-uploads')
      .remove([path]);

    if (removeError) {
      console.error('Failed to delete invalid PO (type mismatch):', {
        userId,
        path,
        detectedKind: kind,
        expectedExtension: pathCheck.extension,
        error: removeError,
      });
    }

    return {
      success: false,
      error: 'Please upload a PDF, JPG, or PNG file.',
    };
  }

  // 5. Success
  return {
    success: true,
    extension: kind.extension,
    sizeBytes: size,
  };
}
