const {getSharedRpc,getBatchContext,recordHolderSkip}=require('./rpc-policy');
const {getHolderAddresses}=require('./nft-holders');
const { ethers } = require('ethers');

// Standard ERC20 ABI (just the balanceOf function)
const ERC20_ABI = [
  'function balanceOf(address owner) view returns (uint256)',
  'function decimals() view returns (uint8)'
];

// Standard ERC721 ABI (NFT)
const ERC721_ABI = [
  'function balanceOf(address owner) view returns (uint256)'
];

// Standard ERC1155 ABI (Multi-token)
const ERC1155_ABI = [
  'function balanceOf(address account, uint256 id) view returns (uint256)'
];

// Common staking contract ABI
const STAKING_ABI = [
  'function balanceOf(address account) view returns (uint256)',
  'function stakedBalanceOf(address account) view returns (uint256)',
  'function userInfo(address account) view returns (uint256 amount, uint256 end, uint256 points, uint256 originalDuration, uint256 lastUpdated)'
];

class BlockchainService {
  constructor(rpcUrl) {
    this.shared = getSharedRpc(rpcUrl);
    this.provider = this.shared.provider;
  }

  read(key,load,options={}) {
    return this.shared.cache.read(`${this.shared.key}:${key}`,load,options);
  }

  /**
   * Check ERC20 token balance
   */
  async checkERC20Balance(walletAddress, contractAddress, minBalance) {
    try {
      const contract = new ethers.Contract(contractAddress, ERC20_ABI, this.provider);
      const balance = await this.read(`balance:${contractAddress.toLowerCase()}:${walletAddress.toLowerCase()}`,()=>contract.balanceOf(walletAddress));
      const decimals = await this.read(`decimals:${contractAddress.toLowerCase()}`,()=>contract.decimals(),{ttl:86400000});

      const formattedBalance = ethers.formatUnits(balance, decimals);
      const minBalanceFormatted = ethers.parseUnits(minBalance.toString(), decimals);

      return {
        hasBalance: balance >= minBalanceFormatted,
        balance: formattedBalance,
        required: minBalance
      };
    } catch (error) {
      console.error(`Error checking ERC20 balance: ${error.message}`);
      throw error;
    }
  }

  /**
   * Check ERC721 NFT balance
   */
  async checkERC721Balance(walletAddress, contractAddress, minBalance = '1', options = {}) {
    try {
      walletAddress=ethers.getAddress(walletAddress).toLowerCase();
      contractAddress=ethers.getAddress(contractAddress).toLowerCase();
      const useHolders=options.useHolderList??!!getBatchContext();
      if(useHolders&&!options.fresh&&process.env.NFT_HOLDERS_ENABLED!=='false'){
        let holders=null;
        try{holders=await getHolderAddresses(contractAddress);}catch{/* An unavailable index is unknown, never proof of a zero balance. */}
        if(holders&&!holders.has(walletAddress)){
          recordHolderSkip();
          return {hasBalance:0n>=BigInt(minBalance),balance:'0',required:minBalance};
        }
      }
      const contract = new ethers.Contract(contractAddress, ERC721_ABI, this.provider);
      const balance = await this.read(`balance:${contractAddress}:${walletAddress}`,()=>contract.balanceOf(walletAddress),options);

      const minBalanceBN = BigInt(minBalance);

      return {
        hasBalance: balance >= minBalanceBN,
        balance: balance.toString(),
        required: minBalance
      };
    } catch (error) {
      console.error(`Error checking ERC721 balance: ${error.message}`);
      throw error;
    }
  }

  /**
   * Check ERC1155 token balance
   * Note: Requires tokenId
   */
  async checkERC1155Balance(walletAddress, contractAddress, tokenId, minBalance = '1') {
    try {
      const contract = new ethers.Contract(contractAddress, ERC1155_ABI, this.provider);
      const balance = await this.read(`erc1155:${contractAddress.toLowerCase()}:${walletAddress.toLowerCase()}:${tokenId}`,()=>contract.balanceOf(walletAddress,tokenId));

      const minBalanceBN = BigInt(minBalance);

      return {
        hasBalance: balance >= minBalanceBN,
        balance: balance.toString(),
        required: minBalance
      };
    } catch (error) {
      console.error(`Error checking ERC1155 balance: ${error.message}`);
      throw error;
    }
  }

  /**
   * Check staked token balance (raw balance only)
   */
  async getStakedBalance(walletAddress, stakingContractAddress) {
    try {
      const contract = new ethers.Contract(stakingContractAddress, STAKING_ABI, this.provider);

      // Try different staking contract methods in order of preference
      let balance;

      // 1. Try userInfo() first (returns struct with amount field)
      try {
        const userInfo = await this.read(`userinfo:${stakingContractAddress.toLowerCase()}:${walletAddress.toLowerCase()}`,()=>contract.userInfo(walletAddress));
        balance = userInfo[0]; // amount is the first field in the struct
        console.log(`Got staked balance from userInfo(): ${ethers.formatUnits(balance, 18)}`);
        return balance;
      } catch (userInfoError) {
        if(!['CALL_EXCEPTION','BAD_DATA'].includes(userInfoError.code))throw userInfoError;
        console.log(`userInfo() failed, trying stakedBalanceOf(): ${userInfoError.message}`);
      }

      // 2. Try stakedBalanceOf()
      try {
        balance = await this.read(`staked:${stakingContractAddress.toLowerCase()}:${walletAddress.toLowerCase()}`,()=>contract.stakedBalanceOf(walletAddress));
        console.log(`Got staked balance from stakedBalanceOf(): ${ethers.formatUnits(balance, 18)}`);
        return balance;
      } catch (stakedBalanceError) {
        if(!['CALL_EXCEPTION','BAD_DATA'].includes(stakedBalanceError.code))throw stakedBalanceError;
        console.log(`stakedBalanceOf() failed, trying balanceOf(): ${stakedBalanceError.message}`);
      }

      // 3. Fall back to balanceOf()
      balance = await this.read(`balance:${stakingContractAddress.toLowerCase()}:${walletAddress.toLowerCase()}`,()=>contract.balanceOf(walletAddress));
      console.log(`Got staked balance from balanceOf(): ${ethers.formatUnits(balance, 18)}`);
      return balance;

    } catch (error) {
      console.error(`Error checking staked balance: ${error.message}`);
      throw error;
    }
  }

  /**
   * Check ERC20 balance including staked tokens
   * Adds wallet balance + staked balance together
   */
  async checkERC20BalanceWithStaking(walletAddress, contractAddress, stakingContractAddress, minBalance) {
    try {
      const contract = new ethers.Contract(contractAddress, ERC20_ABI, this.provider);

      // Get wallet balance
      const walletBalance = await this.read(`balance:${contractAddress.toLowerCase()}:${walletAddress.toLowerCase()}`,()=>contract.balanceOf(walletAddress));

      // Get staked balance
      const stakedBalance = await this.getStakedBalance(walletAddress, stakingContractAddress);

      // Add them together
      const totalBalance = walletBalance + stakedBalance;

      const decimals = await this.read(`decimals:${contractAddress.toLowerCase()}`,()=>contract.decimals(),{ttl:86400000});
      const formattedBalance = ethers.formatUnits(totalBalance, decimals);
      const formattedWalletBalance = ethers.formatUnits(walletBalance, decimals);
      const formattedStakedBalance = ethers.formatUnits(stakedBalance, decimals);
      const minBalanceFormatted = ethers.parseUnits(minBalance.toString(), decimals);

      console.log(`Wallet balance: ${formattedWalletBalance}, Staked balance: ${formattedStakedBalance}, Total: ${formattedBalance}, Required: ${minBalance}`);

      return {
        hasBalance: totalBalance >= minBalanceFormatted,
        balance: formattedBalance,
        required: minBalance
      };
    } catch (error) {
      console.error(`Error checking ERC20 balance with staking: ${error.message}`);
      throw error;
    }
  }

  /**
   * Verify a wallet address owns required tokens based on role config
   */
  async verifyTokenRequirements(walletAddress, roleConfig, options = {}) {
    try {
      // Check based on token type
      switch (roleConfig.token_type) {
        case 'ERC20':
          // If there's a staking contract, try to check both wallet AND staking balance
          if (roleConfig.staking_contract) {
            // A failed staking RPC check is unknown. Falling back to wallet-
            // only balance could incorrectly remove a role held by stakers.
            return await this.checkERC20BalanceWithStaking(
              walletAddress,
              roleConfig.contract_address,
              roleConfig.staking_contract,
              roleConfig.min_balance
            );
          } else {
            // No staking, just check wallet
            return await this.checkERC20Balance(
              walletAddress,
              roleConfig.contract_address,
              roleConfig.min_balance
            );
          }

        case 'ERC721':
          return await this.checkERC721Balance(
            walletAddress,
            roleConfig.contract_address,
            roleConfig.min_balance,
            options
          );

        case 'ERC1155':
          // For ERC1155, min_balance format should be "tokenId:amount"
          const [tokenId, amount] = roleConfig.min_balance.split(':');
          return await this.checkERC1155Balance(
            walletAddress,
            roleConfig.contract_address,
            tokenId,
            amount || '1'
          );

        default:
          throw new Error(`Unsupported token type: ${roleConfig.token_type}`);
      }
    } catch (error) {
      console.error(`Error verifying token requirements: ${error.message}`);
      throw error;
    }
  }

  /**
   * Verify a message signature to prove wallet ownership
   */
  verifySignature(message, signature, expectedAddress) {
    try {
      const recoveredAddress = ethers.verifyMessage(message, signature);
      return recoveredAddress.toLowerCase() === expectedAddress.toLowerCase();
    } catch (error) {
      console.error(`Error verifying signature: ${error.message}`);
      return false;
    }
  }
}

module.exports = BlockchainService;
