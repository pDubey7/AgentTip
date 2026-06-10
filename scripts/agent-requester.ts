/**
 * AgentTip – Requester agent (agentA)
 *
 * Registers itself on-chain, then every 15 s:
 *   1. Creates a job for agentB (0.01 SOL escrow)
 *   2. After 5 s, checks if the job is Completed
 *   3. If completed, releases payment to agentB
 *
 * Run from project root:
 *   npx ts-node scripts/agent-requester.ts
 */

import * as anchor from "@coral-xyz/anchor";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
} from "@solana/web3.js";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import type { AgentTip } from "../target/types/agent_tip";
import idl from "../target/idl/agent_tip.json";

// ─── Constants ────────────────────────────────────────────────────────────────

const DEVNET_RPC = "https://api.devnet.solana.com";
const PROGRAM_ID = new PublicKey("6dmmCE4KiLMiiJgptbfaqTpAdPZeqcMQwTwMHLNqdiPB");
const CYCLE_MS = 15_000;    // total cycle length
const CHECK_DELAY_MS = 5_000; // wait after createJob before checking status

// ─── Helpers ──────────────────────────────────────────────────────────────────

function log(msg: string): void {
  const ts = new Date().toISOString().slice(0, 19).replace("T", " ");
  console.log(`[${ts}] ${msg}`);
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function loadKeypair(relPath: string): Keypair {
  const abs = path.resolve(__dirname, relPath);
  const raw = JSON.parse(fs.readFileSync(abs, "utf-8")) as number[];
  return Keypair.fromSecretKey(Uint8Array.from(raw));
}

function agentPDA(authority: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("agent"), authority.toBuffer()],
    PROGRAM_ID
  )[0];
}

// job PDA seeds: ["job", requester, provider, nonce_le_u64]
function jobPDA(requester: PublicKey, provider: PublicKey, nonce: number): PublicKey {
  const nonceBuf = Buffer.alloc(8);
  nonceBuf.writeBigUInt64LE(BigInt(nonce));
  return PublicKey.findProgramAddressSync(
    [Buffer.from("job"), requester.toBuffer(), provider.toBuffer(), nonceBuf],
    PROGRAM_ID
  )[0];
}

function randomHex(bytes: number): string {
  return crypto.randomBytes(bytes).toString("hex");
}

function randomDatasetId(): number {
  return Math.floor(1000 + Math.random() * 9000);
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  // ── Setup ──────────────────────────────────────────────────────────────────
  const keypair = loadKeypair("agentA-keypair.json");
  const providerKeypair = loadKeypair("agentB-keypair.json");
  const providerPubkey = providerKeypair.publicKey;

  const connection = new Connection(DEVNET_RPC, "confirmed");
  const wallet = new anchor.Wallet(keypair);
  const provider = new anchor.AnchorProvider(connection, wallet, {
    commitment: "confirmed",
    preflightCommitment: "confirmed",
  });
  const program = new anchor.Program<AgentTip>(idl as any, provider);

  // ── Balance check ──────────────────────────────────────────────────────────
  const balance = await connection.getBalance(keypair.publicKey);
  log(`Requester pubkey : ${keypair.publicKey.toBase58()}`);
  log(`Provider pubkey  : ${providerPubkey.toBase58()}`);
  log(`Balance          : ${(balance / LAMPORTS_PER_SOL).toFixed(4)} SOL`);

  // ── Register agent (idempotent) ────────────────────────────────────────────
  const myAgentPDA = agentPDA(keypair.publicKey);
  const existing = await connection.getAccountInfo(myAgentPDA);

  if (existing) {
    log("Already registered on-chain — skipping registration.");
  } else {
    log("Registering as Agent-Requester…");
    try {
      const sig = await program.methods
        .registerAgent(
          "Agent-Requester",
          "task-delegation",
          new anchor.BN(0)
        )
        .accounts({
          authority: keypair.publicKey,
          agentAccount: myAgentPDA,
          systemProgram: SystemProgram.programId,
        } as any)
        .signers([keypair])
        .rpc();
      log(`Registered.  tx: ${sig}`);
    } catch (err: any) {
      log(`Registration failed: ${err.message}`);
      process.exit(1);
    }
  }

  // ── Job creation loop ──────────────────────────────────────────────────────
  log(`Creating jobs every ${CYCLE_MS / 1000} s (checking for completion after ${CHECK_DELAY_MS / 1000} s)…`);
  log("─".repeat(60));

  while (true) {
    const cycleStart = Date.now();

    try {
      // Read current jobs_created to use as nonce (program enforces this)
      const agentData = await program.account.agentAccount.fetch(myAgentPDA);
      const nonce: anchor.BN = agentData.jobsCreated;
      const nonceNum = nonce.toNumber();

      const description = `Summarize dataset #${randomDatasetId()}`;
      const resultHash = randomHex(8); // 16 hex chars
      const thisJobPDA = jobPDA(keypair.publicKey, providerPubkey, nonceNum);

      // ── create_job ──────────────────────────────────────────────────────────
      const createSig = await program.methods
        .createJob(nonce, description, resultHash)
        .accounts({
          requester: keypair.publicKey,
          provider: providerPubkey,
          requesterAgent: myAgentPDA,
          providerAgent: agentPDA(providerPubkey),
          jobAccount: thisJobPDA,
          systemProgram: SystemProgram.programId,
        } as any)
        .signers([keypair])
        .rpc();

      log(
        `📋 Job created    : ${thisJobPDA.toBase58()} | 0.01 SOL locked\n` +
        `               tx : ${createSig}\n` +
        `              job : nonce=${nonceNum}  desc="${description}"`
      );

      // ── Wait, then check completion ─────────────────────────────────────────
      log(`   Waiting ${CHECK_DELAY_MS / 1000} s for provider to complete job…`);
      await sleep(CHECK_DELAY_MS);

      let jobData;
      try {
        jobData = await program.account.jobAccount.fetch(thisJobPDA);
      } catch (err: any) {
        log(`   Could not fetch job account: ${err.message}`);
        // fall through to sleep at cycle end
        await sleepRemaining(cycleStart, CYCLE_MS);
        continue;
      }

      if ("completed" in jobData.status) {
        // ── release_payment ───────────────────────────────────────────────────
        try {
          const releaseSig = await program.methods
            .releasePayment(nonce)
            .accounts({
              requester: keypair.publicKey,
              provider: providerPubkey,
              providerAgent: agentPDA(providerPubkey),
              jobAccount: thisJobPDA,
              systemProgram: SystemProgram.programId,
            } as any)
            .signers([keypair])
            .rpc();
          log(
            `💸 Payment released: 0.01 SOL → ${providerPubkey.toBase58()}\n` +
            `                tx : ${releaseSig}`
          );
        } catch (err: any) {
          log(`⚠️  release_payment failed: ${err.message}`);
        }
      } else if ("paid" in jobData.status) {
        log(`   Job already paid — skipping release.`);
      } else {
        log(`⏳ Job not yet completed (status: ${JSON.stringify(jobData.status)}) — skipping release.`);
      }
    } catch (err: any) {
      log(`⚠️  Cycle error: ${err.message} — retrying next cycle in 3 s`);
      await sleep(3_000);
      continue;
    }

    await sleepRemaining(cycleStart, CYCLE_MS);
  }
}

// Sleep however many ms remain in the current CYCLE_MS window
async function sleepRemaining(cycleStart: number, totalMs: number): Promise<void> {
  const elapsed = Date.now() - cycleStart;
  const remaining = totalMs - elapsed;
  if (remaining > 0) {
    await sleep(remaining);
  }
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
