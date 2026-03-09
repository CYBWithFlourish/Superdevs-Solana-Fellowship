import {
  Connection,
  Keypair,
  SystemProgram,
  Transaction,
  PublicKey,
  LAMPORTS_PER_SOL,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  createInitializeMint2Instruction,
  createMintToInstruction,
  createTransferCheckedInstruction,
  createBurnInstruction,
  createCloseAccountInstruction,
  createAssociatedTokenAccountInstruction,
  getAssociatedTokenAddress,
  createInitializeAccount3Instruction,
} from "@solana/spl-token";

const RPC_URL = "http://localhost:3000";
const conn = new Connection(RPC_URL, "confirmed");

function ok(label: string) { console.log(`  ✅ ${label}`); }
function fail(label: string, err: any) { console.error(`  ❌ ${label}:`, err?.message ?? err); }

async function rpc(method: string, params: any[] = []) {
  const res = await fetch(RPC_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return res.json() as Promise<any>;
}

async function testClusterInfo() {
  console.log("\n🔹 Cluster Info");
  try {
    const ver = await rpc("getVersion");
    console.assert(ver.result["solana-core"], "Missing solana-core");
    ok(`getVersion → ${JSON.stringify(ver.result)}`);
  } catch (e) { fail("getVersion", e); }

  try {
    const slot = await rpc("getSlot");
    console.assert(typeof slot.result === "number", "Slot not a number");
    ok(`getSlot → ${slot.result}`);
  } catch (e) { fail("getSlot", e); }

  try {
    const bh = await rpc("getBlockHeight");
    console.assert(typeof bh.result === "number", "BlockHeight not a number");
    ok(`getBlockHeight → ${bh.result}`);
  } catch (e) { fail("getBlockHeight", e); }

  try {
    const h = await rpc("getHealth");
    console.assert(h.result === "ok", "Health not ok");
    ok(`getHealth → ${h.result}`);
  } catch (e) { fail("getHealth", e); }
}

async function testBlockhash() {
  console.log("\n🔹 Blockhash");
  try {
    const res = await rpc("getLatestBlockhash");
    console.assert(res.result.value.blockhash, "No blockhash");
    console.assert(res.result.context.slot, "No slot in context");
    ok(`getLatestBlockhash → blockhash=${res.result.value.blockhash.slice(0, 12)}...`);
  } catch (e) { fail("getLatestBlockhash", e); }
}

async function testAirdropAndBalance() {
  console.log("\n🔹 Airdrop & Balance");
  const kp = Keypair.generate();
  const pubkey = kp.publicKey.toBase58();

  try {
    const balBefore = await rpc("getBalance", [pubkey]);
    console.assert(balBefore.result.value === 0, "Expected 0 balance");
    ok(`getBalance (before) → ${balBefore.result.value}`);
  } catch (e) { fail("getBalance (before)", e); }

  try {
    const airdrop = await rpc("requestAirdrop", [pubkey, 2 * LAMPORTS_PER_SOL]);
    console.assert(typeof airdrop.result === "string", "Airdrop sig not string");
    ok(`requestAirdrop → sig=${airdrop.result.slice(0, 12)}...`);
  } catch (e) { fail("requestAirdrop", e); }

  try {
    const balAfter = await rpc("getBalance", [pubkey]);
    console.assert(balAfter.result.value === 2 * LAMPORTS_PER_SOL, "Balance mismatch");
    ok(`getBalance (after) → ${balAfter.result.value / LAMPORTS_PER_SOL} SOL`);
  } catch (e) { fail("getBalance (after)", e); }

  try {
    const info = await rpc("getAccountInfo", [pubkey, { encoding: "base64" }]);
    console.assert(info.result.value !== null, "AccountInfo null");
    console.assert(info.result.value.lamports === 2 * LAMPORTS_PER_SOL);
    ok(`getAccountInfo → lamports=${info.result.value.lamports}`);
  } catch (e) { fail("getAccountInfo", e); }

  try {
    const info = await rpc("getAccountInfo", [Keypair.generate().publicKey.toBase58(), { encoding: "base64" }]);
    console.assert(info.result.value === null, "Expected null for unknown account");
    ok("getAccountInfo (unknown) → null");
  } catch (e) { fail("getAccountInfo (unknown)", e); }

  return kp;
}

async function testSOLTransfer(sender: Keypair) {
  console.log("\n🔹 SOL Transfer (System Program)");
  const receiver = Keypair.generate();

  try {
    const { blockhash } = (await conn.getLatestBlockhash()).blockhash
      ? await conn.getLatestBlockhash()
      : { blockhash: (await rpc("getLatestBlockhash")).result.value.blockhash };

    const tx = new Transaction({ recentBlockhash: blockhash, feePayer: sender.publicKey });
    tx.add(
      SystemProgram.transfer({
        fromPubkey: sender.publicKey,
        toPubkey: receiver.publicKey,
        lamports: 0.5 * LAMPORTS_PER_SOL,
      }),
    );
    tx.sign(sender);
    const raw = tx.serialize();
    const encoded = raw.toString("base64");

    const res = await rpc("sendTransaction", [encoded, { encoding: "base64" }]);
    console.assert(typeof res.result === "string", "Expected sig string");
    ok(`sendTransaction (SOL transfer) → sig=${res.result.slice(0, 12)}...`);

    const bal = await rpc("getBalance", [receiver.publicKey.toBase58()]);
    console.assert(bal.result.value === 0.5 * LAMPORTS_PER_SOL, "Receiver balance wrong");
    ok(`Receiver balance → ${bal.result.value / LAMPORTS_PER_SOL} SOL`);

    // Check signature status
    const statuses = await rpc("getSignatureStatuses", [[res.result]]);
    console.assert(statuses.result.value[0]?.confirmationStatus === "confirmed");
    ok(`getSignatureStatuses → confirmed`);
  } catch (e) { fail("SOL Transfer", e); }
}

async function testSPLToken(payer: Keypair) {
  console.log("\n🔹 SPL Token (Mint, Transfer, Burn, Close)");

  const mintKeypair = Keypair.generate();
  const mintPubkey = mintKeypair.publicKey;
  const decimals = 9;

  // --- Create Mint Account ---
  try {
    const rentExempt = await rpc("getMinimumBalanceForRentExemption", [MINT_DATA_SIZE]);
    const { blockhash } = (await rpc("getLatestBlockhash")).result.value;

    const tx = new Transaction({ recentBlockhash: blockhash, feePayer: payer.publicKey });
    tx.add(
      SystemProgram.createAccount({
        fromPubkey: payer.publicKey,
        newAccountPubkey: mintPubkey,
        lamports: rentExempt.result,
        space: MINT_DATA_SIZE,
        programId: TOKEN_PROGRAM_ID,
      }),
      createInitializeMint2Instruction(mintPubkey, decimals, payer.publicKey, null),
    );
    tx.sign(payer, mintKeypair);
    const encoded = tx.serialize().toString("base64");
    const res = await rpc("sendTransaction", [encoded, { encoding: "base64" }]);
    console.assert(!res.error, `Mint creation failed: ${res.error?.message}`);
    ok(`Create Mint → ${mintPubkey.toBase58().slice(0, 12)}...`);
  } catch (e) { fail("Create Mint", e); }

  // --- Create ATA ---
  let ata: PublicKey;
  try {
    ata = await getAssociatedTokenAddress(mintPubkey, payer.publicKey);
    const { blockhash } = (await rpc("getLatestBlockhash")).result.value;

    const tx = new Transaction({ recentBlockhash: blockhash, feePayer: payer.publicKey });
    tx.add(createAssociatedTokenAccountInstruction(payer.publicKey, ata, payer.publicKey, mintPubkey));
    tx.sign(payer);
    const encoded = tx.serialize().toString("base64");
    const res = await rpc("sendTransaction", [encoded, { encoding: "base64" }]);
    console.assert(!res.error, `ATA creation failed: ${res.error?.message}`);
    ok(`Create ATA → ${ata.toBase58().slice(0, 12)}...`);
  } catch (e) { fail("Create ATA", e); return; }

  // --- Mint To ---
  const mintAmount = 1_000_000_000n; // 1 token
  try {
    const { blockhash } = (await rpc("getLatestBlockhash")).result.value;
    const tx = new Transaction({ recentBlockhash: blockhash, feePayer: payer.publicKey });
    tx.add(createMintToInstruction(mintPubkey, ata, payer.publicKey, mintAmount));
    tx.sign(payer);
    const encoded = tx.serialize().toString("base64");
    const res = await rpc("sendTransaction", [encoded, { encoding: "base64" }]);
    console.assert(!res.error, `MintTo failed: ${res.error?.message}`);
    ok(`MintTo ${mintAmount} → ATA`);
  } catch (e) { fail("MintTo", e); }

  // --- getTokenAccountBalance ---
  try {
    const bal = await rpc("getTokenAccountBalance", [ata.toBase58()]);
    console.assert(bal.result.value.amount === mintAmount.toString(), "Token balance mismatch");
    ok(`getTokenAccountBalance → ${bal.result.value.amount} (decimals=${bal.result.value.decimals})`);
  } catch (e) { fail("getTokenAccountBalance", e); }

  // --- getTokenAccountsByOwner ---
  try {
    const res = await rpc("getTokenAccountsByOwner", [
      payer.publicKey.toBase58(),
      { mint: mintPubkey.toBase58() },
      { encoding: "base64" },
    ]);
    console.assert(res.result.value.length >= 1, "Expected at least 1 token account");
    ok(`getTokenAccountsByOwner → ${res.result.value.length} account(s)`);
  } catch (e) { fail("getTokenAccountsByOwner", e); }

  // --- Transfer Checked to new ATA ---
  const receiver = Keypair.generate();
  let receiverAta: PublicKey;
  try {
    // Airdrop receiver for rent
    await rpc("requestAirdrop", [receiver.publicKey.toBase58(), LAMPORTS_PER_SOL]);

    receiverAta = await getAssociatedTokenAddress(mintPubkey, receiver.publicKey);
    const { blockhash } = (await rpc("getLatestBlockhash")).result.value;
    const tx = new Transaction({ recentBlockhash: blockhash, feePayer: payer.publicKey });
    tx.add(createAssociatedTokenAccountInstruction(payer.publicKey, receiverAta, receiver.publicKey, mintPubkey));
    tx.sign(payer);
    const encoded = tx.serialize().toString("base64");
    await rpc("sendTransaction", [encoded, { encoding: "base64" }]);

    const { blockhash: bh2 } = (await rpc("getLatestBlockhash")).result.value;
    const tx2 = new Transaction({ recentBlockhash: bh2, feePayer: payer.publicKey });
    tx2.add(createTransferCheckedInstruction(ata, mintPubkey, receiverAta, payer.publicKey, 500_000_000n, decimals));
    tx2.sign(payer);
    const res = await rpc("sendTransaction", [tx2.serialize().toString("base64"), { encoding: "base64" }]);
    console.assert(!res.error, `TransferChecked failed: ${res.error?.message}`);
    ok("TransferChecked 0.5 tokens → receiver ATA");

    const bal = await rpc("getTokenAccountBalance", [receiverAta.toBase58()]);
    console.assert(bal.result.value.amount === "500000000", "Receiver token balance wrong");
    ok(`Receiver token balance → ${bal.result.value.amount}`);
  } catch (e) { fail("TransferChecked", e); }

  // --- Burn ---
  try {
    const { blockhash } = (await rpc("getLatestBlockhash")).result.value;
    const tx = new Transaction({ recentBlockhash: blockhash, feePayer: payer.publicKey });
    tx.add(createBurnInstruction(ata, mintPubkey, payer.publicKey, 500_000_000n));
    tx.sign(payer);
    const res = await rpc("sendTransaction", [tx.serialize().toString("base64"), { encoding: "base64" }]);
    console.assert(!res.error, `Burn failed: ${res.error?.message}`);
    ok("Burn 0.5 tokens from payer ATA");

    const bal = await rpc("getTokenAccountBalance", [ata.toBase58()]);
    console.assert(bal.result.value.amount === "0", "Payer token balance should be 0");
    ok(`Payer token balance after burn → ${bal.result.value.amount}`);
  } catch (e) { fail("Burn", e); }

  // --- Close Account ---
  try {
    const { blockhash } = (await rpc("getLatestBlockhash")).result.value;
    const tx = new Transaction({ recentBlockhash: blockhash, feePayer: payer.publicKey });
    tx.add(createCloseAccountInstruction(ata, payer.publicKey, payer.publicKey));
    tx.sign(payer);
    const res = await rpc("sendTransaction", [tx.serialize().toString("base64"), { encoding: "base64" }]);
    console.assert(!res.error, `CloseAccount failed: ${res.error?.message}`);
    ok("CloseAccount → payer ATA closed");

    const info = await rpc("getAccountInfo", [ata.toBase58(), { encoding: "base64" }]);
    console.assert(info.result.value === null, "ATA should be null after close");
    ok("Closed ATA → getAccountInfo returns null");
  } catch (e) { fail("CloseAccount", e); }
}

async function testErrorCases() {
  console.log("\n🔹 Error Cases");

  try {
    const res = await rpc("nonExistentMethod");
    console.assert(res.error?.code === -32601, "Expected -32601");
    ok(`Unknown method → code ${res.error.code}`);
  } catch (e) { fail("Unknown method", e); }

  try {
    const res = await rpc("getBalance");
    console.assert(res.error, "Expected error for missing pubkey");
    ok(`getBalance no params → error`);
  } catch (e) { fail("getBalance no params", e); }

  try {
    // Send garbage base64 as a transaction
    const res = await rpc("sendTransaction", ["AAAA", { encoding: "base64" }]);
    console.assert(res.error?.code === -32003, "Expected -32003");
    ok(`sendTransaction (garbage) → code ${res.error.code}`);
  } catch (e) { fail("sendTransaction garbage", e); }

  try {
    const res = await rpc("getMinimumBalanceForRentExemption", [100]);
    console.assert(typeof res.result === "number" && res.result > 0, "Expected positive number");
    ok(`getRentExemption(100) → ${res.result}`);
  } catch (e) { fail("getRentExemption", e); }
}

const MINT_DATA_SIZE = 82;

async function main() {
  console.log("=== Mini Solana Validator Test Suite ===");
  console.log(`Target: ${RPC_URL}\n`);

  await testClusterInfo();
  await testBlockhash();
  const payer = await testAirdropAndBalance();
  if (payer) {
    await testSOLTransfer(payer);
    await testSPLToken(payer);
  }
  await testErrorCases();

  console.log("\n=== All tests complete ===");
}

main().catch(console.error);
