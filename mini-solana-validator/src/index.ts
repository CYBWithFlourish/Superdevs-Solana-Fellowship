import express, { Request, Response } from "express";
import crypto from "crypto";
import bs58 from "bs58";
import nacl from "tweetnacl";
import { PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";

type Account = {
  pubkey: PublicKey;
  lamports: number;
  owner: PublicKey;
  data: Uint8Array;
  executable: boolean;
  rentEpoch: number;
};

type SignatureStatus = {
  slot: number;
  confirmations: null;
  err: null;
  confirmationStatus: "confirmed";
};

type JsonRpcResponse = { jsonrpc: "2.0"; id: any; result?: any; error?: { code: number; message: string } };

const SYSTEM_PROGRAM_ID = new PublicKey("11111111111111111111111111111111");
const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA_PROGRAM_ID = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

const MINT_DATA_SIZE = 82;
const TOKEN_ACCOUNT_DATA_SIZE = 165;
const JSON_RPC_VERSION = "2.0";

class InMemoryLedger {
  private accounts: Map<string, Account> = new Map();
  private issuedBlockhashes: Map<string, { slot: number; blockHeight: number }> = new Map();
  private signatureStatuses: Map<string, SignatureStatus> = new Map();
  private slot = 1;
  private blockHeight = 1;

  constructor() {
    this.ensureProgramAccounts();
  }

  private ensureProgramAccounts() {
    // Program ids themselves exist for ownership checks.
    [SYSTEM_PROGRAM_ID, TOKEN_PROGRAM_ID, ATA_PROGRAM_ID].forEach((programId) => {
      const key = programId.toBase58();
      if (!this.accounts.has(key)) {
        this.accounts.set(key, {
          pubkey: programId,
          lamports: 0,
          owner: programId,
          data: new Uint8Array(),
          executable: true,
          rentEpoch: 0,
        });
      }
    });
  }

  getContext() {
    return { slot: this.slot };
  }

  getSlot() {
    return this.slot;
  }

  getBlockHeight() {
    return this.blockHeight;
  }

  getVersion() {
    return { "solana-core": "mini-solana-validator", "feature-set": 1 };
  }

  getHealth() {
    return "ok";
  }

  getMinimumBalanceForRentExemption(dataSize: number) {
    return (dataSize + 128) * 2;
  }

  getBalance(pubkey: string) {
    const account = this.accounts.get(pubkey);
    return account ? account.lamports : 0;
  }

  getAccountInfo(pubkey: string) {
    const account = this.accounts.get(pubkey);
    if (!account) return null;
    return this.serializeAccountInfo(account);
  }

  requestAirdrop(pubkey: string, lamports: number) {
    const key = new PublicKey(pubkey);
    const existing = this.accounts.get(pubkey);
    if (existing) {
      existing.lamports += lamports;
    } else {
      this.accounts.set(pubkey, {
        pubkey: key,
        lamports,
        owner: SYSTEM_PROGRAM_ID,
        data: new Uint8Array(),
        executable: false,
        rentEpoch: 0,
      });
    }
    const signature = bs58.encode(crypto.randomBytes(64));
    this.signatureStatuses.set(signature, {
      slot: this.slot,
      confirmations: null,
      err: null,
      confirmationStatus: "confirmed",
    });
    this.bumpSlot();
    return signature;
  }

  issueBlockhash() {
    const blockhash = bs58.encode(crypto.randomBytes(32));
    this.issuedBlockhashes.set(blockhash, { slot: this.slot, blockHeight: this.blockHeight });
    return {
      context: { slot: this.slot },
      value: {
        blockhash,
        lastValidBlockHeight: this.blockHeight + 150,
      },
    };
  }

  getSignatureStatuses(signatures: string[]) {
    return {
      context: { slot: this.slot },
      value: signatures.map((sig) => this.signatureStatuses.get(sig) ?? null),
    };
  }

  getTokenAccountBalance(pubkey: string) {
    const account = this.accounts.get(pubkey);
    if (!account || !account.owner.equals(TOKEN_PROGRAM_ID)) {
      throw new Error("Account is not a token account");
    }
    if (account.data.length < TOKEN_ACCOUNT_DATA_SIZE) throw new Error("Token account uninitialized");
    const tokenAccount = decodeTokenAccount(account.data);
    const mintAccount = this.accounts.get(tokenAccount.mint.toBase58());
    if (!mintAccount) {
      throw new Error("Mint account not found");
    }
    if (mintAccount.data.length < MINT_DATA_SIZE) throw new Error("Mint not initialized");
    const mint = decodeMint(mintAccount.data);
    const amount = tokenAccount.amount;
    const decimals = mint.decimals;
    const uiAmount = Number(amount) / 10 ** decimals;
    return {
      context: { slot: this.slot },
      value: { amount: amount.toString(), decimals, uiAmount },
    };
  }

  getTokenAccountsByOwner(owner: string, filter: any) {
    const results: Array<{ pubkey: string; account: Record<string, any> }> = [];
    for (const [pubkey, account] of this.accounts.entries()) {
      if (!account.owner.equals(TOKEN_PROGRAM_ID)) continue;
      if (account.data.length < TOKEN_ACCOUNT_DATA_SIZE) continue;
      const tokenAccount = decodeTokenAccount(account.data);
      if (tokenAccount.owner.toBase58() !== owner) continue;
      if (filter.mint && tokenAccount.mint.toBase58() !== filter.mint) continue;
      if (filter.programId && account.owner.toBase58() !== filter.programId) continue;
      results.push({ pubkey, account: this.serializeAccountInfo(account) });
    }
    return { context: { slot: this.slot }, value: results };
  }

  async processTransaction(encodedTx: string) {
    const raw = Buffer.from(encodedTx, "base64");
    const tx = Transaction.from(raw);
    const recentBlockhash = tx.recentBlockhash;
    if (!recentBlockhash || !this.issuedBlockhashes.has(recentBlockhash)) {
      throw new Error("Unknown blockhash");
    }

    this.verifySignatures(tx);
    this.executeInstructions(tx);

    const signature = tx.signatures[0]?.signature;
    const signatureBase58 = signature ? bs58.encode(signature) : bs58.encode(crypto.randomBytes(64));
    this.signatureStatuses.set(signatureBase58, {
      slot: this.slot,
      confirmations: null,
      err: null,
      confirmationStatus: "confirmed",
    });
    this.bumpSlot();
    return signatureBase58;
  }

  private bumpSlot() {
    this.slot += 1;
    this.blockHeight += 1;
  }

  private verifySignatures(tx: Transaction) {
    const message = tx.serializeMessage();
    const compiled = tx.compileMessage();
    const required = compiled.header.numRequiredSignatures;
    for (let i = 0; i < required; i++) {
      const pubkey = compiled.accountKeys[i];
      const sig = tx.signatures[i]?.signature;
      if (!sig) throw new Error("Missing signature");
      if (sig.every((b) => b === 0)) throw new Error("Zero signature");
      if (!nacl.sign.detached.verify(message, sig, pubkey.toBytes())) {
        throw new Error("Signature verification failed");
      }
    }
  }

  private executeInstructions(tx: Transaction) {
    for (const ix of tx.instructions) {
      const programId = ix.programId.toBase58();
      if (programId === SYSTEM_PROGRAM_ID.toBase58()) {
        this.handleSystemInstruction(ix);
      } else if (programId === TOKEN_PROGRAM_ID.toBase58()) {
        this.handleTokenInstruction(ix);
      } else if (programId === ATA_PROGRAM_ID.toBase58()) {
        this.handleAtaInstruction(ix);
      } else {
        throw new Error("Unsupported program");
      }
    }
  }

  private handleSystemInstruction(ix: TransactionInstruction) {
    const data = Buffer.from(ix.data);
    const discriminator = data.readUInt32LE(0);
    if (discriminator === 0) {
      this.systemCreateAccount(ix, data);
    } else if (discriminator === 2) {
      this.systemTransfer(ix, data);
    } else {
      throw new Error("Unsupported system instruction");
    }
  }

  private systemCreateAccount(ix: TransactionInstruction, data: Buffer) {
    if (ix.keys.length < 2) throw new Error("CreateAccount requires 2 accounts");
    const payerKey = ix.keys[0];
    const newAccountKey = ix.keys[1];
    if (!newAccountKey.isSigner) throw new Error("New account must be signer");
    const lamports = Number(data.readBigUInt64LE(4));
    const space = Number(data.readBigUInt64LE(12));
    const owner = new PublicKey(data.slice(20, 52));

    const payer = this.accounts.get(payerKey.pubkey.toBase58());
    if (!payer || payer.lamports < lamports) throw new Error("Insufficient payer balance");
    const newAccount = this.accounts.get(newAccountKey.pubkey.toBase58());
    if (newAccount && (newAccount.lamports > 0 || newAccount.data.length > 0)) {
      throw new Error("Account already exists");
    }
    payer.lamports -= lamports;
    this.accounts.set(newAccountKey.pubkey.toBase58(), {
      pubkey: newAccountKey.pubkey,
      lamports,
      owner,
      data: new Uint8Array(space),
      executable: false,
      rentEpoch: 0,
    });
  }

  private systemTransfer(ix: TransactionInstruction, data: Buffer) {
    if (ix.keys.length < 2) throw new Error("Transfer requires 2 accounts");
    const fromMeta = ix.keys[0];
    const toMeta = ix.keys[1];
    if (!fromMeta.isSigner) throw new Error("Transfer requires signer");
    const lamports = Number(data.readBigUInt64LE(4));

    const from = this.accounts.get(fromMeta.pubkey.toBase58());
    const to = this.accounts.get(toMeta.pubkey.toBase58()) ?? {
      pubkey: toMeta.pubkey,
      lamports: 0,
      owner: SYSTEM_PROGRAM_ID,
      data: new Uint8Array(),
      executable: false,
      rentEpoch: 0,
    };
    if (!from || from.lamports < lamports) throw new Error("Insufficient funds");

    from.lamports -= lamports;
    to.lamports += lamports;
    this.accounts.set(toMeta.pubkey.toBase58(), to);
  }

  private handleTokenInstruction(ix: TransactionInstruction) {
    const data = Buffer.from(ix.data);
    const discriminator = data.readUInt8(0);
    switch (discriminator) {
      case 20:
        this.tokenInitializeMint2(ix, data);
        break;
      case 18:
        this.tokenInitializeAccount3(ix, data);
        break;
      case 7:
        this.tokenMintTo(ix, data);
        break;
      case 3:
        this.tokenTransfer(ix, data);
        break;
      case 12:
        this.tokenTransferChecked(ix, data);
        break;
      case 8:
        this.tokenBurn(ix, data);
        break;
      case 9:
        this.tokenCloseAccount(ix);
        break;
      default:
        throw new Error("Unsupported token instruction");
    }
  }

  private tokenInitializeMint2(ix: TransactionInstruction, data: Buffer) {
    if (ix.keys.length < 1) throw new Error("InitializeMint2 requires mint account");
    if (data.length < 67) throw new Error("Invalid data length");
    const mintMeta = ix.keys[0];
    const decimals = data.readUInt8(1);
    const mintAuthority = new PublicKey(data.slice(2, 34));
    const hasFreeze = data.readUInt8(34);
    const freezeAuthority = new PublicKey(data.slice(35, 67));

    const mintAccount = this.accounts.get(mintMeta.pubkey.toBase58());
    if (!mintAccount) throw new Error("Mint account missing");
    if (mintAccount.data.length >= MINT_DATA_SIZE) {
      const current = decodeMint(mintAccount.data);
      if (current.isInitialized) throw new Error("Mint already initialized");
    }
    mintAccount.owner = TOKEN_PROGRAM_ID;
    mintAccount.data = encodeMint({
      mintAuthorityOption: 1,
      mintAuthority,
      supply: 0n,
      decimals,
      isInitialized: 1,
      freezeAuthorityOption: hasFreeze ? 1 : 0,
      freezeAuthority: hasFreeze ? freezeAuthority : new PublicKey(new Uint8Array(32)),
    });
  }

  private tokenInitializeAccount3(ix: TransactionInstruction, data: Buffer) {
    if (ix.keys.length < 2) throw new Error("InitializeAccount3 requires token and mint accounts");
    if (data.length < 33) throw new Error("Invalid data length");
    const tokenMeta = ix.keys[0];
    const mintMeta = ix.keys[1];
    const owner = new PublicKey(data.slice(1, 33));

    const tokenAccount = this.accounts.get(tokenMeta.pubkey.toBase58());
    if (!tokenAccount) throw new Error("Token account missing");
    if (tokenAccount.data.length >= TOKEN_ACCOUNT_DATA_SIZE) {
      const decoded = decodeTokenAccount(tokenAccount.data);
      if (decoded.state !== 0) throw new Error("Token account already initialized");
    }
    const mintAccount = this.accounts.get(mintMeta.pubkey.toBase58());
    if (!mintAccount) throw new Error("Mint account missing");
    if (mintAccount.data.length < MINT_DATA_SIZE) throw new Error("Mint not initialized");

    tokenAccount.owner = TOKEN_PROGRAM_ID;
    tokenAccount.data = encodeTokenAccount({
      mint: mintMeta.pubkey,
      owner,
      amount: 0n,
      state: 1,
    });
  }

  private tokenMintTo(ix: TransactionInstruction, data: Buffer) {
    if (ix.keys.length < 3) throw new Error("MintTo requires mint, destination, authority");
    if (data.length < 9) throw new Error("Invalid data length");
    const mintMeta = ix.keys[0];
    const destMeta = ix.keys[1];
    const authMeta = ix.keys[2];
    if (!authMeta.isSigner) throw new Error("Mint authority must sign");
    const amount = data.readBigUInt64LE(1);

    const mintAccount = this.accounts.get(mintMeta.pubkey.toBase58());
    const destAccount = this.accounts.get(destMeta.pubkey.toBase58());
    if (!mintAccount || !destAccount) throw new Error("Accounts missing");
    if (mintAccount.data.length < MINT_DATA_SIZE) throw new Error("Mint not initialized");
    if (destAccount.data.length < TOKEN_ACCOUNT_DATA_SIZE) throw new Error("Destination not initialized");
    if (!destAccount.owner.equals(TOKEN_PROGRAM_ID)) throw new Error("Destination not a token account");
    const mint = decodeMint(mintAccount.data);
    if (!mint.isInitialized) throw new Error("Mint not initialized");
    if (mint.mintAuthorityOption !== 1 || !mint.mintAuthority.equals(authMeta.pubkey)) {
      throw new Error("Invalid mint authority");
    }
    const destToken = decodeTokenAccount(destAccount.data);
    destToken.amount += amount;
    mint.supply += amount;
    destAccount.data = encodeTokenAccount(destToken);
    mintAccount.data = encodeMint(mint);
  }

  private tokenTransfer(ix: TransactionInstruction, data: Buffer) {
    if (ix.keys.length < 3) throw new Error("Transfer requires source, destination, owner");
    if (data.length < 9) throw new Error("Invalid data length");
    const sourceMeta = ix.keys[0];
    const destMeta = ix.keys[1];
    const ownerMeta = ix.keys[2];
    if (!ownerMeta.isSigner) throw new Error("Owner must sign");
    const amount = data.readBigUInt64LE(1);

    const source = this.accounts.get(sourceMeta.pubkey.toBase58());
    const dest = this.accounts.get(destMeta.pubkey.toBase58());
    if (!source || !dest) throw new Error("Accounts missing");
    if (source.data.length < TOKEN_ACCOUNT_DATA_SIZE || dest.data.length < TOKEN_ACCOUNT_DATA_SIZE) {
      throw new Error("Token account not initialized");
    }
    if (!source.owner.equals(TOKEN_PROGRAM_ID) || !dest.owner.equals(TOKEN_PROGRAM_ID)) {
      throw new Error("Not a token account");
    }
    const sourceToken = decodeTokenAccount(source.data);
    if (!sourceToken.owner.equals(ownerMeta.pubkey)) throw new Error("Owner mismatch");
    if (sourceToken.amount < amount) throw new Error("Insufficient token balance");

    const destToken = decodeTokenAccount(dest.data);
    sourceToken.amount -= amount;
    destToken.amount += amount;
    source.data = encodeTokenAccount(sourceToken);
    dest.data = encodeTokenAccount(destToken);
  }

  private tokenTransferChecked(ix: TransactionInstruction, data: Buffer) {
    if (ix.keys.length < 4) throw new Error("TransferChecked requires source, mint, dest, owner");
    if (data.length < 10) throw new Error("Invalid data length");
    const sourceMeta = ix.keys[0];
    const mintMeta = ix.keys[1];
    const destMeta = ix.keys[2];
    const ownerMeta = ix.keys[3];
    if (!ownerMeta.isSigner) throw new Error("Owner must sign");
    const amount = data.readBigUInt64LE(1);
    const decimals = data.readUInt8(9);

    const source = this.accounts.get(sourceMeta.pubkey.toBase58());
    const dest = this.accounts.get(destMeta.pubkey.toBase58());
    const mintAccount = this.accounts.get(mintMeta.pubkey.toBase58());
    if (!source || !dest || !mintAccount) throw new Error("Accounts missing");
    if (source.data.length < TOKEN_ACCOUNT_DATA_SIZE || dest.data.length < TOKEN_ACCOUNT_DATA_SIZE) {
      throw new Error("Token account not initialized");
    }
    if (mintAccount.data.length < MINT_DATA_SIZE) throw new Error("Mint not initialized");
    if (!source.owner.equals(TOKEN_PROGRAM_ID) || !dest.owner.equals(TOKEN_PROGRAM_ID)) {
      throw new Error("Not a token account");
    }
    const mint = decodeMint(mintAccount.data);
    if (mint.decimals !== decimals) throw new Error("Decimals mismatch");

    const sourceToken = decodeTokenAccount(source.data);
    const destToken = decodeTokenAccount(dest.data);
    if (!sourceToken.owner.equals(ownerMeta.pubkey)) throw new Error("Owner mismatch");
    if (sourceToken.amount < amount) throw new Error("Insufficient token balance");
    sourceToken.amount -= amount;
    destToken.amount += amount;
    source.data = encodeTokenAccount(sourceToken);
    dest.data = encodeTokenAccount(destToken);
  }

  private tokenBurn(ix: TransactionInstruction, data: Buffer) {
    if (ix.keys.length < 3) throw new Error("Burn requires token, mint, owner");
    if (data.length < 9) throw new Error("Invalid data length");
    const tokenMeta = ix.keys[0];
    const mintMeta = ix.keys[1];
    const ownerMeta = ix.keys[2];
    if (!ownerMeta.isSigner) throw new Error("Owner must sign");
    const amount = data.readBigUInt64LE(1);

    const tokenAccount = this.accounts.get(tokenMeta.pubkey.toBase58());
    const mintAccount = this.accounts.get(mintMeta.pubkey.toBase58());
    if (!tokenAccount || !mintAccount) throw new Error("Accounts missing");
    if (tokenAccount.data.length < TOKEN_ACCOUNT_DATA_SIZE || mintAccount.data.length < MINT_DATA_SIZE) {
      throw new Error("Account not initialized");
    }
    if (!tokenAccount.owner.equals(TOKEN_PROGRAM_ID)) throw new Error("Not a token account");
    const token = decodeTokenAccount(tokenAccount.data);
    if (!token.owner.equals(ownerMeta.pubkey)) throw new Error("Owner mismatch");
    if (token.amount < amount) throw new Error("Insufficient token balance");
    const mint = decodeMint(mintAccount.data);
    if (mint.supply < amount) throw new Error("Supply underflow");

    token.amount -= amount;
    mint.supply -= amount;
    tokenAccount.data = encodeTokenAccount(token);
    mintAccount.data = encodeMint(mint);
  }

  private tokenCloseAccount(ix: TransactionInstruction) {
    if (ix.keys.length < 3) throw new Error("CloseAccount requires account, destination, owner");
    const accountMeta = ix.keys[0];
    const destMeta = ix.keys[1];
    const ownerMeta = ix.keys[2];
    if (!ownerMeta.isSigner) throw new Error("Owner must sign");

    const account = this.accounts.get(accountMeta.pubkey.toBase58());
    if (!account) throw new Error("Account missing");
  if (account.data.length < TOKEN_ACCOUNT_DATA_SIZE) throw new Error("Account not initialized");
  if (!account.owner.equals(TOKEN_PROGRAM_ID)) throw new Error("Not a token account");
    const token = decodeTokenAccount(account.data);
    if (!token.owner.equals(ownerMeta.pubkey)) throw new Error("Owner mismatch");
    if (token.amount !== 0n) throw new Error("Balance not zero");
    const destination = this.accounts.get(destMeta.pubkey.toBase58()) ?? {
      pubkey: destMeta.pubkey,
      lamports: 0,
      owner: SYSTEM_PROGRAM_ID,
      data: new Uint8Array(),
      executable: false,
      rentEpoch: 0,
    };
    destination.lamports += account.lamports;
    this.accounts.set(destMeta.pubkey.toBase58(), destination);
    this.accounts.delete(accountMeta.pubkey.toBase58());
  }

  private handleAtaInstruction(ix: TransactionInstruction) {
    // Create associated token account instruction uses discriminator 0 or empty.
    const data = Buffer.from(ix.data);
    if (data.length > 0 && data.readUInt8(0) !== 0) {
      throw new Error("Unsupported ATA instruction");
    }
    if (ix.keys.length < 6) throw new Error("Create ATA requires 6 accounts");
    const payer = ix.keys[0];
    const ata = ix.keys[1];
    const owner = ix.keys[2];
    const mint = ix.keys[3];
    const systemProgram = ix.keys[4];
    const tokenProgram = ix.keys[5];

    if (!payer.isSigner) throw new Error("Payer must sign");
    if (!systemProgram.pubkey.equals(SYSTEM_PROGRAM_ID)) throw new Error("Invalid system program");
    if (!tokenProgram.pubkey.equals(TOKEN_PROGRAM_ID)) throw new Error("Invalid token program");

    const [derived] = PublicKey.findProgramAddressSync(
      [owner.pubkey.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), mint.pubkey.toBuffer()],
      ATA_PROGRAM_ID,
    );
    if (!derived.equals(ata.pubkey)) throw new Error("ATA derivation mismatch");

    const payerAccount = this.accounts.get(payer.pubkey.toBase58());
    if (!payerAccount) throw new Error("Payer missing");
    const rentExemption = this.getMinimumBalanceForRentExemption(TOKEN_ACCOUNT_DATA_SIZE);
    if (payerAccount.lamports < rentExemption) throw new Error("Insufficient payer lamports");
    if (this.accounts.has(ata.pubkey.toBase58())) throw new Error("ATA already exists");

    payerAccount.lamports -= rentExemption;
    this.accounts.set(ata.pubkey.toBase58(), {
      pubkey: ata.pubkey,
      lamports: rentExemption,
      owner: TOKEN_PROGRAM_ID,
      data: encodeTokenAccount({
        mint: mint.pubkey,
        owner: owner.pubkey,
        amount: 0n,
        state: 1,
      }),
      executable: false,
      rentEpoch: 0,
    });
  }

  private serializeAccountInfo(account: Account) {
    return {
      data: [Buffer.from(account.data).toString("base64"), "base64"],
      executable: account.executable,
      lamports: account.lamports,
      owner: account.owner.toBase58(),
      rentEpoch: account.rentEpoch,
    };
  }
}

type MintLayout = {
  mintAuthorityOption: number;
  mintAuthority: PublicKey;
  supply: bigint;
  decimals: number;
  isInitialized: number;
  freezeAuthorityOption: number;
  freezeAuthority: PublicKey;
};

function encodeMint(layout: MintLayout) {
  const buf = Buffer.alloc(MINT_DATA_SIZE);
  buf.writeUInt32LE(layout.mintAuthorityOption, 0);
  layout.mintAuthority.toBuffer().copy(buf, 4);
  buf.writeBigUInt64LE(layout.supply, 36);
  buf.writeUInt8(layout.decimals, 44);
  buf.writeUInt8(layout.isInitialized, 45);
  buf.writeUInt32LE(layout.freezeAuthorityOption, 46);
  layout.freezeAuthority.toBuffer().copy(buf, 50);
  return new Uint8Array(buf);
}

function decodeMint(data: Uint8Array): MintLayout {
  const buf = Buffer.from(data);
  return {
    mintAuthorityOption: buf.readUInt32LE(0),
    mintAuthority: new PublicKey(buf.slice(4, 36)),
    supply: buf.readBigUInt64LE(36),
    decimals: buf.readUInt8(44),
    isInitialized: buf.readUInt8(45),
    freezeAuthorityOption: buf.readUInt32LE(46),
    freezeAuthority: new PublicKey(buf.slice(50, 82)),
  };
}

type TokenAccountLayout = {
  mint: PublicKey;
  owner: PublicKey;
  amount: bigint;
  state: number;
};

function encodeTokenAccount(layout: TokenAccountLayout) {
  const buf = Buffer.alloc(TOKEN_ACCOUNT_DATA_SIZE);
  layout.mint.toBuffer().copy(buf, 0);
  layout.owner.toBuffer().copy(buf, 32);
  buf.writeBigUInt64LE(layout.amount, 64);
  // delegate option + delegate
  Buffer.alloc(36).copy(buf, 72);
  buf.writeUInt8(layout.state, 108);
  Buffer.alloc(12).copy(buf, 109);
  buf.writeBigUInt64LE(0n, 121);
  Buffer.alloc(36).copy(buf, 129);
  return new Uint8Array(buf);
}

function decodeTokenAccount(data: Uint8Array): TokenAccountLayout {
  const buf = Buffer.from(data);
  return {
    mint: new PublicKey(buf.slice(0, 32)),
    owner: new PublicKey(buf.slice(32, 64)),
    amount: buf.readBigUInt64LE(64),
    state: buf.readUInt8(108),
  };
}

function makeError(id: any, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: JSON_RPC_VERSION, id, error: { code, message } };
}

function makeResult(id: any, result: any): JsonRpcResponse {
  return { jsonrpc: JSON_RPC_VERSION, id, result };
}

const ledger = new InMemoryLedger();

const app = express();
app.use(express.json({ limit: "5mb" }));

app.post("/", async (req: Request, res: Response) => {
  const { jsonrpc, id, method, params } = req.body ?? {};
  if (jsonrpc !== JSON_RPC_VERSION || !method) {
    res.json(makeError(id, -32600, "Invalid request"));
    return;
  }

  try {
    switch (method) {
      case "getVersion":
        res.json(makeResult(id, ledger.getVersion()));
        break;
      case "getSlot":
        res.json(makeResult(id, ledger.getSlot()));
        break;
      case "getBlockHeight":
        res.json(makeResult(id, ledger.getBlockHeight()));
        break;
      case "getHealth":
        res.json(makeResult(id, ledger.getHealth()));
        break;
      case "getLatestBlockhash":
        res.json(makeResult(id, ledger.issueBlockhash()));
        break;
      case "getBalance": {
        const pubkey = params?.[0];
        if (!pubkey) throw new Error("Missing pubkey");
        res.json(makeResult(id, { context: ledger.getContext(), value: ledger.getBalance(pubkey) }));
        break;
      }
      case "getAccountInfo": {
        const pubkey = params?.[0];
        if (!pubkey) throw new Error("Missing pubkey");
        res.json(makeResult(id, { context: ledger.getContext(), value: ledger.getAccountInfo(pubkey) }));
        break;
      }
      case "getMinimumBalanceForRentExemption": {
        const size = params?.[0];
        if (typeof size !== "number") throw new Error("Invalid params");
        res.json(makeResult(id, ledger.getMinimumBalanceForRentExemption(size)));
        break;
      }
      case "requestAirdrop": {
        const [pubkey, lamports] = params ?? [];
        if (!pubkey || typeof lamports !== "number") throw new Error("Invalid params");
        const sig = ledger.requestAirdrop(pubkey, lamports);
        res.json(makeResult(id, sig));
        break;
      }
      case "sendTransaction": {
        const [encodedTx] = params ?? [];
        if (!encodedTx || typeof encodedTx !== "string") throw new Error("Invalid params");
        const sig = await ledger.processTransaction(encodedTx);
        res.json(makeResult(id, sig));
        break;
      }
      case "getSignatureStatuses": {
        const [signatures] = params ?? [];
        if (!Array.isArray(signatures)) throw new Error("Invalid params");
        res.json(makeResult(id, ledger.getSignatureStatuses(signatures)));
        break;
      }
      case "getTokenAccountBalance": {
        const pubkey = params?.[0];
        if (!pubkey) throw new Error("Missing pubkey");
        res.json(makeResult(id, ledger.getTokenAccountBalance(pubkey)));
        break;
      }
      case "getTokenAccountsByOwner": {
        const [owner, filter] = params ?? [];
        if (!owner || !filter) throw new Error("Invalid params");
        res.json(makeResult(id, ledger.getTokenAccountsByOwner(owner, filter)));
        break;
      }
      default:
        res.json(makeError(id, -32601, "Method not found"));
    }
  } catch (err: any) {
    const msg = typeof err?.message === "string" ? err.message : "Internal error";
    const code = method === "sendTransaction" ? -32003 : -32602;
    res.json(makeError(id, code, msg));
  }
});

const PORT = 3000;
app.listen(PORT, () => {
  console.log(`Mini Solana Validator running on port ${PORT}`);
});
