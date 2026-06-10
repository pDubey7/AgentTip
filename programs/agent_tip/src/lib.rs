use anchor_lang::prelude::*;
use anchor_lang::system_program;

declare_id!("6dmmCE4KiLMiiJgptbfaqTpAdPZeqcMQwTwMHLNqdiPB");

// ─── Instructions ────────────────────────────────────────────────────────────

#[program]
pub mod agent_tip {
    use super::*;

    pub fn register_agent(
        ctx: Context<RegisterAgent>,
        name: String,
        capability: String,
        price_per_job: u64,
    ) -> Result<()> {
        require!(name.len() <= 32, AgentTipError::NameTooLong);
        require!(capability.len() <= 64, AgentTipError::CapabilityTooLong);

        let agent = &mut ctx.accounts.agent_account;
        agent.authority = ctx.accounts.authority.key();
        agent.name = name;
        agent.capability = capability;
        agent.price_per_job = price_per_job;
        agent.jobs_completed = 0;
        agent.total_earned = 0;
        agent.is_active = true;
        agent.jobs_created = 0;
        agent.bump = ctx.bumps.agent_account;

        Ok(())
    }

    pub fn create_job(
        ctx: Context<CreateJob>,
        job_nonce: u64,
        description: String,
        result_hash: String,
    ) -> Result<()> {
        require!(
            job_nonce == ctx.accounts.requester_agent.jobs_created,
            AgentTipError::InvalidJobNonce
        );
        require!(description.len() <= 128, AgentTipError::DescriptionTooLong);

        let amount = ctx.accounts.provider_agent.price_per_job;

        let job = &mut ctx.accounts.job_account;
        job.requester = ctx.accounts.requester.key();
        job.provider = ctx.accounts.provider.key();
        job.amount = amount;
        job.description = description;
        job.result_hash = result_hash;
        job.status = JobStatus::Open;
        job.created_at = Clock::get()?.unix_timestamp;
        job.job_nonce = job_nonce;
        job.bump = ctx.bumps.job_account;

        // Lock escrow: transfer from requester wallet into the job PDA
        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.to_account_info(),
                system_program::Transfer {
                    from: ctx.accounts.requester.to_account_info(),
                    to: ctx.accounts.job_account.to_account_info(),
                },
            ),
            amount,
        )?;

        ctx.accounts.requester_agent.jobs_created += 1;

        Ok(())
    }

    pub fn complete_job(ctx: Context<CompleteJob>, _job_nonce: u64) -> Result<()> {
        ctx.accounts.job_account.status = JobStatus::Completed;
        Ok(())
    }

    pub fn release_payment(ctx: Context<ReleasePayment>, _job_nonce: u64) -> Result<()> {
        let amount = ctx.accounts.job_account.amount;

        // Transfer escrowed lamports from job PDA to provider wallet.
        // The PDA is owned by this program, so we manipulate lamports directly.
        {
            let job_info = ctx.accounts.job_account.to_account_info();
            **job_info.try_borrow_mut_lamports()? -= amount;
            **ctx.accounts.provider.try_borrow_mut_lamports()? += amount;
        }

        ctx.accounts.provider_agent.jobs_completed += 1;
        ctx.accounts.provider_agent.total_earned += amount;
        ctx.accounts.job_account.status = JobStatus::Paid;

        Ok(())
    }
}

// ─── Account Contexts ────────────────────────────────────────────────────────

#[derive(Accounts)]
pub struct RegisterAgent<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,

    #[account(
        init,
        payer = authority,
        space = AgentAccount::LEN,
        seeds = [b"agent", authority.key().as_ref()],
        bump
    )]
    pub agent_account: Account<'info, AgentAccount>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(job_nonce: u64)]
pub struct CreateJob<'info> {
    #[account(mut)]
    pub requester: Signer<'info>,

    /// CHECK: Only used as a seed source; validated indirectly via provider_agent PDA
    pub provider: AccountInfo<'info>,

    #[account(
        mut,
        seeds = [b"agent", requester.key().as_ref()],
        bump = requester_agent.bump,
        constraint = requester_agent.authority == requester.key() @ AgentTipError::Unauthorized,
        constraint = requester_agent.is_active @ AgentTipError::AgentNotActive,
    )]
    pub requester_agent: Account<'info, AgentAccount>,

    #[account(
        seeds = [b"agent", provider.key().as_ref()],
        bump = provider_agent.bump,
        constraint = provider_agent.is_active @ AgentTipError::AgentNotActive,
    )]
    pub provider_agent: Account<'info, AgentAccount>,

    #[account(
        init,
        payer = requester,
        space = JobAccount::LEN,
        seeds = [
            b"job",
            requester.key().as_ref(),
            provider.key().as_ref(),
            &job_nonce.to_le_bytes(),
        ],
        bump
    )]
    pub job_account: Account<'info, JobAccount>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(job_nonce: u64)]
pub struct CompleteJob<'info> {
    #[account(mut)]
    pub provider: Signer<'info>,

    /// CHECK: Validated via job_account.requester constraint below
    pub requester: AccountInfo<'info>,

    #[account(
        mut,
        seeds = [
            b"job",
            requester.key().as_ref(),
            provider.key().as_ref(),
            &job_nonce.to_le_bytes(),
        ],
        bump = job_account.bump,
        constraint = job_account.provider == provider.key() @ AgentTipError::Unauthorized,
        constraint = job_account.requester == requester.key() @ AgentTipError::InvalidRequester,
        constraint = job_account.status == JobStatus::Open @ AgentTipError::InvalidJobStatus,
    )]
    pub job_account: Account<'info, JobAccount>,
}

#[derive(Accounts)]
#[instruction(job_nonce: u64)]
pub struct ReleasePayment<'info> {
    #[account(mut)]
    pub requester: Signer<'info>,

    /// CHECK: Validated via job_account.provider and provider_agent seeds
    #[account(mut)]
    pub provider: AccountInfo<'info>,

    #[account(
        mut,
        seeds = [b"agent", provider.key().as_ref()],
        bump = provider_agent.bump,
        constraint = provider_agent.authority == provider.key() @ AgentTipError::InvalidProvider,
    )]
    pub provider_agent: Account<'info, AgentAccount>,

    #[account(
        mut,
        seeds = [
            b"job",
            requester.key().as_ref(),
            provider.key().as_ref(),
            &job_nonce.to_le_bytes(),
        ],
        bump = job_account.bump,
        constraint = job_account.requester == requester.key() @ AgentTipError::Unauthorized,
        constraint = job_account.provider == provider.key() @ AgentTipError::InvalidProvider,
        constraint = job_account.status == JobStatus::Completed @ AgentTipError::InvalidJobStatus,
    )]
    pub job_account: Account<'info, JobAccount>,

    pub system_program: Program<'info, System>,
}

// ─── State ───────────────────────────────────────────────────────────────────

#[account]
pub struct AgentAccount {
    pub authority: Pubkey,    // 32
    pub name: String,         // 4 + 32
    pub capability: String,   // 4 + 64
    pub price_per_job: u64,   // 8
    pub jobs_completed: u64,  // 8
    pub total_earned: u64,    // 8
    pub is_active: bool,      // 1
    pub jobs_created: u64,    // 8  — tracks nonce for PDA seeds
    pub bump: u8,             // 1
}

impl AgentAccount {
    // 8 discriminator + 32 + (4+32) + (4+64) + 8 + 8 + 8 + 1 + 8 + 1 = 178
    pub const LEN: usize = 8 + 32 + 36 + 68 + 8 + 8 + 8 + 1 + 8 + 1;
}

#[account]
pub struct JobAccount {
    pub requester: Pubkey,  // 32
    pub provider: Pubkey,   // 32
    pub amount: u64,        // 8
    pub description: String, // 4 + 128
    pub result_hash: String, // 4 + 64
    pub status: JobStatus,  // 1
    pub created_at: i64,    // 8
    pub job_nonce: u64,     // 8
    pub bump: u8,           // 1
}

impl JobAccount {
    // 8 discriminator + 32 + 32 + 8 + (4+128) + (4+64) + 1 + 8 + 8 + 1 = 298
    pub const LEN: usize = 8 + 32 + 32 + 8 + 132 + 68 + 1 + 8 + 8 + 1;
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, PartialEq, Eq)]
pub enum JobStatus {
    Open,
    Completed,
    Paid,
}

// ─── Errors ──────────────────────────────────────────────────────────────────

#[error_code]
pub enum AgentTipError {
    #[msg("Signer is not the authority for this agent")]
    Unauthorized,
    #[msg("Agent is not active")]
    AgentNotActive,
    #[msg("job_nonce must equal requester's current jobs_created count")]
    InvalidJobNonce,
    #[msg("Job status is not valid for this operation")]
    InvalidJobStatus,
    #[msg("Provider pubkey does not match the job")]
    InvalidProvider,
    #[msg("Requester pubkey does not match the job")]
    InvalidRequester,
    #[msg("Name must be 32 characters or fewer")]
    NameTooLong,
    #[msg("Capability must be 64 characters or fewer")]
    CapabilityTooLong,
    #[msg("Description must be 128 characters or fewer")]
    DescriptionTooLong,
}
