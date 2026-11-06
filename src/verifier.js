const {withVerificationBatch,getRpcStats}=require('./rpc-policy');
const cron = require('node-cron');
const db = require('./database-mongo');
const BlockchainService = require('./blockchain');

class VerificationService {
  constructor(client, rpcUrl) {
    this.client = client;
    this.blockchainService = new BlockchainService(rpcUrl);
    this.isRunning = false;
  }

  /**
   * Start the periodic verification cron job
   * Runs every 24 hours by default
   */
  start(intervalHours = 24) {
    if(this.job)return;
    // Cron format: minute hour day month dayOfWeek
    // Run at midnight every day for 24-hour interval
    const cronExpression = intervalHours === 24
      ? '0 0 * * *'  // Daily at midnight
      : `0 */${intervalHours} * * *`;  // Every N hours

    console.log(`Starting verification service (runs every ${intervalHours} hours)`);

    this.job = cron.schedule(cronExpression, async () => {
      await this.runVerification();
    });

    // A full startup scan can generate a large RPC burst after every restart.
    // Keep it opt-in; the daily schedule and per-registration checks remain.
    if (process.env.VERIFY_ON_STARTUP === 'true') {
      this.startupTimer=setTimeout(() => {
        console.log('Running initial verification check (VERIFY_ON_STARTUP=true)...');
        this.runVerification();
      }, 10000);
    } else {
      console.log('Skipping startup verification; scheduled daily verification remains active (set VERIFY_ON_STARTUP=true to run now)');
    }
  }

  /**
   * Run verification for all users across all guilds
   */
  async runVerification() {
    if (this.isRunning) {
      console.log('Verification already running, skipping...');
      return;
    }

    this.isRunning = true;
    const before=getRpcStats();
    return withVerificationBatch(async()=>{
    console.log(`[${new Date().toISOString()}] Starting periodic verification...`);

    try {
      const users = await db.getAllUsers();
      console.log(`Checking ${users.length} verified users...`);

      let totalRolesAdded = 0;
      let totalRolesRemoved = 0;
      let errors = 0;

      for (const user of users) {
        try {
          const result = await this.verifyUser(user);
          totalRolesAdded += result.rolesAdded;
          totalRolesRemoved += result.rolesRemoved;
        } catch (error) {
          console.error(`Error verifying user ${user.discord_id}:`, error.message);
          errors++;
        }

        // Small delay to avoid rate limiting
        await this.sleep(500);
      }

      console.log(`[${new Date().toISOString()}] Verification complete!`);
      console.log(`  Roles added: ${totalRolesAdded}`);
      console.log(`  Roles removed: ${totalRolesRemoved}`);
      console.log(`  Errors: ${errors}`);

      // Also update NFT status for Blaze registrations
      await this.updateBlazeNftStatuses();

    } catch (error) {
      console.error('Error during verification run:', error);
    } finally {
      this.isRunning = false;
      const after=getRpcStats();
      console.log('[Verification RPC usage]',Object.fromEntries(Object.keys(after).map(key=>[key,after[key]-before[key]])));
    }
    });
  }

  /**
   * Verify a single user across all guilds they're in
   */
  async verifyUser(user) {
    let rolesAdded = 0;
    let rolesRemoved = 0;

    // Get all guilds the bot is in
    for (const [guildId, guild] of this.client.guilds.cache) {
      try {
        // Check if user is in this guild
        const member = await guild.members.fetch(user.discord_id).catch(() => null);
        if (!member) continue;

        // Get role configs for this guild
        const roleConfigs = await db.getRoleConfigs(guildId);
        if (roleConfigs.length === 0) continue;

        // Check each role requirement
        for (const config of roleConfigs) {
          try {
            const result = await this.checkAndUpdateRole(member, user, config);
            if (result.added) rolesAdded++;
            if (result.removed) rolesRemoved++;
          } catch (error) {
            console.error(`Error checking role ${config.role_id} for user ${user.discord_id}:`, error.message);
          }
        }

        await db.updateLastChecked(user.discord_id);

      } catch (error) {
        console.error(`Error processing guild ${guildId} for user ${user.discord_id}:`, error.message);
      }
    }

    return { rolesAdded, rolesRemoved };
  }

  /**
   * Check token balance and update role accordingly
   * Checks ALL wallets - user qualifies if ANY wallet meets requirements
   */
  async checkAndUpdateRole(member, user, roleConfig) {
    const result = { added: false, removed: false };

    try {
      // Get all wallets for this user
      const userWallets = await db.getWallets(user.discord_id);
      if (userWallets.length === 0) {
        console.log(`No wallets found for user ${user.discord_id}`);
        return result;
      }

      // Check if ANY wallet has required tokens
      let meetsRequirements = false;
      let balanceInfo = null;
      let walletsChecked = 0;
      let walletCheckFailures = 0;

      for (const wallet of userWallets) {
        try {
          const balanceCheck = await this.blockchainService.verifyTokenRequirements(
            wallet.wallet_address,
            roleConfig
          );
          walletsChecked++;

          if (balanceCheck.hasBalance) {
            meetsRequirements = true;
            balanceInfo = balanceCheck;
            break; // Found qualifying wallet, no need to check others
          }
        } catch (error) {
          walletCheckFailures++;
          console.error(`Error checking wallet ${wallet.wallet_address}:`, error.message);
        }
      }

      // A failed RPC call is unknown, not proof of an insufficient balance.
      // Preserve the current Discord role unless a wallet qualifies or every
      // wallet was checked successfully and none qualifies.
      if (!meetsRequirements && walletCheckFailures > 0) {
        console.warn(`Skipping role update for ${roleConfig.role_id} / ${user.discord_id}: ${walletCheckFailures} of ${userWallets.length} wallet check(s) failed; result is unknown`);
        return { ...result, unknown: true, walletsChecked };
      }

      const role = member.guild.roles.cache.get(roleConfig.role_id);
      if (!role) {
        console.log(`Role ${roleConfig.role_id} not found in guild ${member.guild.id}`);
        return result;
      }

      const hasRole = member.roles.cache.has(roleConfig.role_id);

      // Add role if user has tokens but doesn't have role
      if (meetsRequirements && !hasRole) {
        await member.roles.add(role);
        await db.logVerification(
          user.discord_id,
          member.guild.id,
          roleConfig.role_id,
          'added',
          'Periodic verification - qualified via one of their wallets'
        );
        console.log(`Added role ${role.name} to ${user.username} (${user.discord_id})`);
        result.added = true;
      }

      // Remove role if user doesn't have tokens but has role
      if (!meetsRequirements && hasRole) {
        await member.roles.remove(role);
        await db.logVerification(
          user.discord_id,
          member.guild.id,
          roleConfig.role_id,
          'removed',
          `Insufficient balance on all ${userWallets.length} wallet(s)`
        );
        console.log(`Removed role ${role.name} from ${user.username} (${user.discord_id})`);
        result.removed = true;
      }

    } catch (error) {
      throw error;
    }

    return result;
  }

  /**
   * Update NFT holding status for all Blaze registrations
   */
  async updateBlazeNftStatuses() {
    try {
      const blazeApi = require('./blaze-api');
      const registrations = await db.getAllBlazeRegistrations();

      if (registrations.length === 0) return;

      console.log(`Checking NFT status for ${registrations.length} Blaze registration(s)...`);

      let updated = 0;
      let errors = 0;

      for (const reg of registrations) {
        try {
          const nftCount = await blazeApi.getWalletObeezNftCount(reg.wallet_address);
          const holdsNft = nftCount > 0;
          await db.updateBlazeNftStatus(reg.blaze_username, holdsNft, nftCount);
          updated++;

          if (holdsNft !== reg.holds_nft) {
            console.log(`Blaze user ${reg.blaze_username}: NFT status changed to ${holdsNft}`);
          }
        } catch (error) {
          console.error(`Error checking NFT for Blaze user ${reg.blaze_username}:`, error.message);
          errors++;
        }

        await this.sleep(500);
      }

      console.log(`Blaze NFT check complete: ${updated} updated, ${errors} errors`);
    } catch (error) {
      console.error('Error updating Blaze NFT statuses:', error);
    }
  }

  /**
   * Helper function to sleep
   */
  sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /**
   * Stop the verification service
   */
  stop() {
    clearTimeout(this.startupTimer);
    if (this.job) {
      this.job.stop();
      this.job=null;
      console.log('Verification service stopped');
    }
  }
}

module.exports = VerificationService;
