/**
 * AgentTip – Provider agent (agentB)
 *
 * Registers itself on-chain, then polls devnet every 3 s for Open jobs
 * where it is the provider and calls complete_job on each one found.
 *
 * Run from project root:
 *   npx ts-node scripts/agent-provider.ts
 */

import * as anchor from "@coral-xyz/anchor";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
} from "@solana/web3.js";
import * as fs from "fs";
import * as path from "path";
import type { AgentTip } from "../target/types/agent_tip";
import idl from "../target/idl/agent_tip.json";

// ─── Constants ────────────────────────────────────────────────────────────────

const DEVNET_RPC = "https://api.devnet.solana.com";
const PROGRAM_ID = new PublicKey("6dmmCE4KiLMiiJgptbfaqTpAdPZeqcMQwTwMHLNqdiPB");
const POLL_MS = 3_000;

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

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  // ── Setup ──────────────────────────────────────────────────────────────────
  const keypair = loadKeypair("agentB-keypair.json");
  const connection = new Connection(DEVNET_RPC, "confirmed");
  const wallet = new anchor.Wallet(keypair);
  const provider = new anchor.AnchorProvider(connection, wallet, {
    commitment: "confirmed",
    preflightCommitment: "confirmed",
  });
  const program = new anchor.Program<AgentTip>(idl as any, provider);

  // ── Balance check ──────────────────────────────────────────────────────────
  const balance = await connection.getBalance(keypair.publicKey);
  log(`Provider pubkey : ${keypair.publicKey.toBase58()}`);
  log(`Balance         : ${(balance / LAMPORTS_PER_SOL).toFixed(4)} SOL`);

  // ── Register agent (idempotent) ────────────────────────────────────────────
  const myAgentPDA = agentPDA(keypair.publicKey);
  const existing = await connection.getAccountInfo(myAgentPDA);

  if (existing) {
    log("Already registered on-chain — skipping registration.");
  } else {
    log("Registering as Agent-Provider…");
    try {
      const sig = await program.methods
        .registerAgent(
          "Agent-Provider",
          "data-summarization",
          new anchor.BN(10_000_000)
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

  // ── Poll loop ──────────────────────────────────────────────────────────────
  log(`Polling for Open jobs every ${POLL_MS / 1000} s…`);
  log("─".repeat(60));

  while (true) {
    try {
      // JobAccount layout (Borsh after 8-byte discriminator):
      //   requester : Pubkey (32 B)  → offset  8
      //   provider  : Pubkey (32 B)  → offset 40
      const openJobs = (
        await program.account.jobAccount.all([
          {
            memcmp: {
              offset: 8 + 32, // skip discriminator + requester
              bytes: keypair.publicKey.toBase58(),
            },
          },
        ])
      ).filter((j) => "open" in j.account.status);

      if (openJobs.length > 0) {
        log(`Found ${openJobs.length} open job(s) — completing…`);
      }

      for (const job of openJobs) {
        try {
          const nonce: anchor.BN = job.account.jobNonce;
          const sig = await program.methods
            .completeJob(nonce)
            .accounts({
              provider: keypair.publicKey,
              requester: job.account.requester,
              jobAccount: job.publicKey,
            } as any)
            .signers([keypair])
            .rpc();
          log(
            `✅ Job completed : ${job.publicKey.toBase58()}\n` +
            `             tx : ${sig}`
          );
        } catch (err: any) {
          log(`⚠️  complete_job failed (${job.publicKey.toBase58()}): ${err.message}`);
        }
      }
    } catch (err: any) {
      log(`⚠️  Poll error: ${err.message} — retrying in ${POLL_MS / 1000} s`);
    }

    await sleep(POLL_MS);
  }
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
