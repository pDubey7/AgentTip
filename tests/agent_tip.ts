import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import { AgentTip } from "../target/types/agent_tip";
import {
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
} from "@solana/web3.js";
import { assert } from "chai";
import * as fs from "fs";
import * as path from "path";

// ─── Keypair persistence ───────────────────────────────────────────────────

function loadOrCreateKeypair(filepath: string): Keypair {
  const abs = path.resolve(__dirname, "..", filepath);
  if (fs.existsSync(abs)) {
    const raw = JSON.parse(fs.readFileSync(abs, "utf-8"));
    return Keypair.fromSecretKey(Uint8Array.from(raw));
  }
  const kp = Keypair.generate();
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, JSON.stringify(Array.from(kp.secretKey)));
  return kp;
}

const agentA = loadOrCreateKeypair("scripts/agentA-keypair.json");
const agentB = loadOrCreateKeypair("scripts/agentB-keypair.json");

console.log("\n  ── AgentTip keypairs ──────────────────────────────────────");
console.log(`  agentA: ${agentA.publicKey.toBase58()}`);
console.log(`  agentB: ${agentB.publicKey.toBase58()}`);
console.log("  ───────────────────────────────────────────────────────────\n");

// ─── Suite ─────────────────────────────────────────────────────────────────

describe("agent_tip", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);

  const program = anchor.workspace.AgentTip as Program<AgentTip>;

  // ─── Helpers ─────────────────────────────────────────────────────────────

  function agentPDA(authority: PublicKey): PublicKey {
    return PublicKey.findProgramAddressSync(
      [Buffer.from("agent"), authority.toBuffer()],
      program.programId
    )[0];
  }

  function jobPDA(
    requester: PublicKey,
    prov: PublicKey,
    nonce: number
  ): PublicKey {
    const nonceBuf = Buffer.alloc(8);
    nonceBuf.writeBigUInt64LE(BigInt(nonce));
    return PublicKey.findProgramAddressSync(
      [
        Buffer.from("job"),
        requester.toBuffer(),
        prov.toBuffer(),
        nonceBuf,
      ],
      program.programId
    )[0];
  }

  // ─── Setup ───────────────────────────────────────────────────────────────

  before(async () => {
    const MIN_SOL = 0.5;
    const minLamports = MIN_SOL * LAMPORTS_PER_SOL;

    const [balA, balB] = await Promise.all([
      provider.connection.getBalance(agentA.publicKey),
      provider.connection.getBalance(agentB.publicKey),
    ]);

    const insufficient: { name: string; pubkey: PublicKey; balance: number }[] = [];
    if (balA < minLamports) insufficient.push({ name: "agentA", pubkey: agentA.publicKey, balance: balA });
    if (balB < minLamports) insufficient.push({ name: "agentB", pubkey: agentB.publicKey, balance: balB });

    if (insufficient.length > 0) {
      const lines = insufficient.map(
        ({ name, pubkey, balance }) =>
          `  ${name} has ${(balance / LAMPORTS_PER_SOL).toFixed(4)} SOL — needs ${MIN_SOL} SOL\n` +
          `  Address: ${pubkey.toBase58()}\n` +
          `  Visit:   https://faucet.solana.com`
      );
      throw new Error(
        `Fund agentA/agentB with devnet SOL before running tests.\n\n` +
          lines.join("\n\n")
      );
    }

    console.log(
      `  agentA balance: ${(balA / LAMPORTS_PER_SOL).toFixed(4)} SOL`
    );
    console.log(
      `  agentB balance: ${(balB / LAMPORTS_PER_SOL).toFixed(4)} SOL`
    );
  });

  // ─── Tests ───────────────────────────────────────────────────────────────

  it("registers agentA", async () => {
    await program.methods
      .registerAgent("AgentA", "data-analysis", new anchor.BN(10_000_000))
      .accounts({
        authority: agentA.publicKey,
        agentAccount: agentPDA(agentA.publicKey),
        systemProgram: SystemProgram.programId,
      })
      .signers([agentA])
      .rpc();

    const data = await program.account.agentAccount.fetch(
      agentPDA(agentA.publicKey)
    );
    assert.equal(data.name, "AgentA");
    assert.equal(data.capability, "data-analysis");
    assert.equal(data.pricePerJob.toNumber(), 10_000_000);
    assert.equal(data.jobsCompleted.toNumber(), 0);
    assert.equal(data.isActive, true);
    assert.ok(data.authority.equals(agentA.publicKey));
  });

  it("registers agentB", async () => {
    await program.methods
      .registerAgent("AgentB", "task-execution", new anchor.BN(10_000_000))
      .accounts({
        authority: agentB.publicKey,
        agentAccount: agentPDA(agentB.publicKey),
        systemProgram: SystemProgram.programId,
      })
      .signers([agentB])
      .rpc();

    const data = await program.account.agentAccount.fetch(
      agentPDA(agentB.publicKey)
    );
    assert.equal(data.name, "AgentB");
    assert.equal(data.isActive, true);
    assert.ok(data.authority.equals(agentB.publicKey));
  });

  it("agentA creates a job for agentB, locking 0.01 SOL escrow", async () => {
    const nonce = new anchor.BN(0);

    await program.methods
      .createJob(nonce, "Analyze dataset and return summary", "QmHash123abc")
      .accounts({
        requester: agentA.publicKey,
        provider: agentB.publicKey,
        requesterAgent: agentPDA(agentA.publicKey),
        providerAgent: agentPDA(agentB.publicKey),
        jobAccount: jobPDA(agentA.publicKey, agentB.publicKey, 0),
        systemProgram: SystemProgram.programId,
      })
      .signers([agentA])
      .rpc();

    const job = await program.account.jobAccount.fetch(
      jobPDA(agentA.publicKey, agentB.publicKey, 0)
    );
    assert.ok(job.requester.equals(agentA.publicKey));
    assert.ok(job.provider.equals(agentB.publicKey));
    assert.equal(job.amount.toNumber(), 10_000_000);
    assert.equal(job.description, "Analyze dataset and return summary");
    assert.deepEqual(job.status, { open: {} });

    const escrowBalance = await provider.connection.getBalance(
      jobPDA(agentA.publicKey, agentB.publicKey, 0)
    );
    assert.isAtLeast(escrowBalance, 10_000_000);

    const agentAData = await program.account.agentAccount.fetch(
      agentPDA(agentA.publicKey)
    );
    assert.equal(agentAData.jobsCreated.toNumber(), 1);
  });

  it("agentB completes the job", async () => {
    const nonce = new anchor.BN(0);

    await program.methods
      .completeJob(nonce)
      .accounts({
        provider: agentB.publicKey,
        requester: agentA.publicKey,
        jobAccount: jobPDA(agentA.publicKey, agentB.publicKey, 0),
      })
      .signers([agentB])
      .rpc();

    const job = await program.account.jobAccount.fetch(
      jobPDA(agentA.publicKey, agentB.publicKey, 0)
    );
    assert.deepEqual(job.status, { completed: {} });
  });

  it("agentA releases payment → agentB receives SOL", async () => {
    const nonce = new anchor.BN(0);
    const balanceBefore = await provider.connection.getBalance(
      agentB.publicKey
    );

    await program.methods
      .releasePayment(nonce)
      .accounts({
        requester: agentA.publicKey,
        provider: agentB.publicKey,
        providerAgent: agentPDA(agentB.publicKey),
        jobAccount: jobPDA(agentA.publicKey, agentB.publicKey, 0),
        systemProgram: SystemProgram.programId,
      })
      .signers([agentA])
      .rpc();

    const job = await program.account.jobAccount.fetch(
      jobPDA(agentA.publicKey, agentB.publicKey, 0)
    );
    assert.deepEqual(job.status, { paid: {} });

    const agentBData = await program.account.agentAccount.fetch(
      agentPDA(agentB.publicKey)
    );
    assert.equal(
      agentBData.jobsCompleted.toNumber(),
      1,
      "agentB.jobs_completed should be 1"
    );
    assert.equal(
      agentBData.totalEarned.toNumber(),
      10_000_000,
      "agentB.total_earned should be 0.01 SOL"
    );

    const balanceAfter = await provider.connection.getBalance(agentB.publicKey);
    assert.isAbove(
      balanceAfter,
      balanceBefore,
      "agentB SOL balance should have increased after payment release"
    );
  });
});
