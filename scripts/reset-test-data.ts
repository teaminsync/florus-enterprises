import { createClient } from '@supabase/supabase-js';
import { config } from 'dotenv';

/**
 * Reset DEMO test data only.
 *
 * Deletes, for the four demo trade accounts ONLY:
 *  - cart items
 *  - orders (cascades to order_items and order_status_history)
 *  - uploaded PO files (storage folder named after each demo user id)
 *  - auto_refunds ledger rows
 *
 * NEVER touches: trade applications, profiles, auth users, products, categories,
 * or any data belonging to any other user (real customers included).
 *
 * Safety:
 *  - Dry run by default. Pass --execute to actually delete.
 *  - Aborts unless every demo id maps to its expected demo email.
 *  - Compares counts for everything else before and after, and reports any change.
 *
 * Usage:
 *   npx tsx scripts/reset-test-data.ts             (dry run, deletes nothing)
 *   npx tsx scripts/reset-test-data.ts --execute   (delete demo test activity)
 */

config({ path: '.env.local' });

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const supabaseSecretKey = process.env.SUPABASE_SECRET_KEY;

if (!supabaseUrl || !supabaseSecretKey) {
  console.error('Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SECRET_KEY in .env.local');
  process.exit(1);
}

const supabase = createClient(supabaseUrl, supabaseSecretKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});

const EXECUTE = process.argv.includes('--execute');

const DEMO_ACCOUNTS: Array<{ id: string; email: string }> = [
  { id: '6c6fb237-1406-4919-8b88-82715b8b7983', email: 'doctor@florus.in' },
  { id: 'a5cadc17-d5da-4881-b8a7-612bba07db27', email: 'pharmacy@florus.in' },
  { id: '0939e65c-cdb6-48b4-b3c1-dd64d029591e', email: 'retailer@florus.in' },
  { id: 'eb9b6515-0df3-427a-ae60-d19fabb3ad56', email: 'hospital@florus.in' },
];
const DEMO_IDS = DEMO_ACCOUNTS.map((a) => a.id);
const DEMO_ID_LIST = `(${DEMO_IDS.join(',')})`;

interface Snapshot {
  demoCarts: number;
  demoOrders: number;
  demoRefunds: number;
  demoFiles: string[];
  otherCarts: number;
  otherOrders: number;
  otherRefunds: number;
  applications: number;
  profiles: number;
  authUsers: number;
}

async function verifyDemoAccounts(): Promise<boolean> {
  let ok = true;
  for (const demo of DEMO_ACCOUNTS) {
    const { data, error } = await supabase.auth.admin.getUserById(demo.id);
    const email = data?.user?.email?.toLowerCase();
    if (error || email !== demo.email) {
      console.error(
        `ABORT: ${demo.id} is not the expected demo account (${demo.email}); found: ${email ?? 'none'}`
      );
      ok = false;
    }
  }
  return ok;
}

async function countRows(table: string, apply: (q: any) => any): Promise<number> {
  const { count, error } = await apply(
    supabase.from(table).select('*', { count: 'exact', head: true })
  );
  if (error) throw new Error(`Count failed for ${table}: ${error.message}`);
  return count ?? 0;
}

async function listFolderFiles(folder: string): Promise<string[]> {
  const paths: string[] = [];
  const pageSize = 100;
  let offset = 0;
  while (true) {
    const { data, error } = await supabase.storage
      .from('po-uploads')
      .list(folder, { limit: pageSize, offset });
    if (error) throw new Error(`Failed to list folder ${folder}: ${error.message}`);
    if (!data || data.length === 0) break;
    for (const item of data) {
      if (item.name !== '.emptyFolderPlaceholder') paths.push(`${folder}/${item.name}`);
    }
    if (data.length < pageSize) break;
    offset += pageSize;
  }
  return paths;
}

async function snapshot(): Promise<Snapshot> {
  const { data: usersData, error: usersError } = await supabase.auth.admin.listUsers({
    page: 1,
    perPage: 1000,
  });
  if (usersError) throw new Error(`Failed to list auth users: ${usersError.message}`);

  const demoFiles: string[] = [];
  for (const id of DEMO_IDS) {
    demoFiles.push(...(await listFolderFiles(id)));
  }

  return {
    demoCarts: await countRows('cart_items', (q) => q.in('user_id', DEMO_IDS)),
    demoOrders: await countRows('orders', (q) => q.in('user_id', DEMO_IDS)),
    demoRefunds: await countRows('auto_refunds', (q) => q.in('user_id', DEMO_IDS)),
    demoFiles,
    otherCarts: await countRows('cart_items', (q) => q.not('user_id', 'in', DEMO_ID_LIST)),
    otherOrders: await countRows('orders', (q) => q.not('user_id', 'in', DEMO_ID_LIST)),
    otherRefunds: await countRows('auto_refunds', (q) => q.not('user_id', 'in', DEMO_ID_LIST)),
    applications: await countRows('trade_applications', (q) => q),
    profiles: await countRows('profiles', (q) => q),
    authUsers: usersData.users.length,
  };
}

function printSnapshot(label: string, s: Snapshot) {
  console.log(`\n--- ${label} ---`);
  console.log(`Demo carts:      ${s.demoCarts}`);
  console.log(`Demo orders:     ${s.demoOrders}`);
  console.log(`Demo refunds:    ${s.demoRefunds}`);
  console.log(`Demo PO files:   ${s.demoFiles.length}`);
  console.log(`Other users' carts / orders / refunds: ${s.otherCarts} / ${s.otherOrders} / ${s.otherRefunds}`);
  console.log(`Applications: ${s.applications}  Profiles: ${s.profiles}  Auth users: ${s.authUsers}`);
}

async function main() {
  console.log(EXECUTE ? '=== RESET DEMO DATA (EXECUTE) ===' : '=== RESET DEMO DATA (DRY RUN) ===');

  if (!(await verifyDemoAccounts())) {
    process.exit(1);
  }
  console.log('Demo accounts verified.');

  const before = await snapshot();
  printSnapshot('Before', before);

  if (!EXECUTE) {
    console.log('\nDRY RUN: nothing was deleted. Re-run with --execute to delete the demo activity above.');
    return;
  }

  console.log('\nDeleting...');

  const { error: cartError, count: cartCount } = await supabase
    .from('cart_items')
    .delete({ count: 'exact' })
    .in('user_id', DEMO_IDS);
  if (cartError) throw new Error(`Failed to delete cart items: ${cartError.message}`);
  console.log(`Deleted ${cartCount ?? 0} cart items`);

  let filesDeleted = 0;
  for (let i = 0; i < before.demoFiles.length; i += 100) {
    const chunk = before.demoFiles.slice(i, i + 100);
    const { data, error } = await supabase.storage.from('po-uploads').remove(chunk);
    if (error) throw new Error(`Failed to delete PO files: ${error.message}`);
    filesDeleted += data?.length ?? 0;
  }
  console.log(`Deleted ${filesDeleted} PO files`);

  const { error: orderError, count: orderCount } = await supabase
    .from('orders')
    .delete({ count: 'exact' })
    .in('user_id', DEMO_IDS);
  if (orderError) throw new Error(`Failed to delete orders: ${orderError.message}`);
  console.log(`Deleted ${orderCount ?? 0} orders (items and history cascade)`);

  const { error: refundError, count: refundCount } = await supabase
    .from('auto_refunds')
    .delete({ count: 'exact' })
    .in('user_id', DEMO_IDS);
  if (refundError) throw new Error(`Failed to delete auto_refunds: ${refundError.message}`);
  console.log(`Deleted ${refundCount ?? 0} auto_refunds rows`);

  const after = await snapshot();
  printSnapshot('After', after);

  console.log('\n--- Verification ---');
  let allOk = true;
  const mustBeZero: Array<[string, number]> = [
    ['demo carts', after.demoCarts],
    ['demo orders', after.demoOrders],
    ['demo refunds', after.demoRefunds],
    ['demo PO files', after.demoFiles.length],
  ];
  for (const [label, value] of mustBeZero) {
    const ok = value === 0;
    console.log(`${ok ? 'PASS' : 'FAIL'}: ${label} = ${value} (expected 0)`);
    if (!ok) allOk = false;
  }
  const mustBeUnchanged: Array<[string, number, number]> = [
    ["other users' carts", before.otherCarts, after.otherCarts],
    ["other users' orders", before.otherOrders, after.otherOrders],
    ["other users' refunds", before.otherRefunds, after.otherRefunds],
    ['applications', before.applications, after.applications],
    ['profiles', before.profiles, after.profiles],
    ['auth users', before.authUsers, after.authUsers],
  ];
  for (const [label, b, a] of mustBeUnchanged) {
    const ok = b === a;
    console.log(`${ok ? 'PASS' : 'FAIL'}: ${label} before=${b} after=${a}`);
    if (!ok) allOk = false;
  }

  if (!allOk) {
    console.error('\nSOME CHECKS FAILED. Review the output above.');
    process.exit(1);
  }
  console.log('\nReset complete. Only demo test activity was removed.');
}

main().catch((err) => {
  console.error('Unexpected error:', err);
  process.exit(1);
});
