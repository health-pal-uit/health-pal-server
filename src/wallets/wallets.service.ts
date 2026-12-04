import {
  Injectable,
  InternalServerErrorException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Wallet } from './entities/wallet.entity';
import { User } from 'src/users/entities/user.entity';
import { ethers } from 'ethers';
import { BlockchainService } from 'src/blockchain/blockchain.service';
import { TokenTransactionsService } from 'src/token_transactions/token_transactions.service';
import {
  TokenTransactionStatus,
  TokenTransactionType,
} from 'src/token_transactions/entities/token_transaction.entity';

@Injectable()
export class WalletsService {
  constructor(
    @InjectRepository(Wallet) private walletsRepository: Repository<Wallet>,
    private blockchainService: BlockchainService,
    private tokenTransactionsService: TokenTransactionsService,
  ) {}

  async createForUser(user: User): Promise<Wallet> {
    const { address } = ethers.Wallet.createRandom();
    const wallet = this.walletsRepository.create({
      user,
      address,
      chain_id: 'sepolia',
      token_balance_cache: 0,
    });
    return this.walletsRepository.save(wallet);
  }

  async findByUserId(userId: string): Promise<Wallet | null> {
    return this.walletsRepository.findOne({
      where: { user: { id: userId } },
      relations: ['user'],
    });
  }

  async updateBalanceCache(walletId: string, newBalance: number): Promise<void> {
    await this.walletsRepository.update(walletId, { token_balance_cache: newBalance });
  }

  async topup(
    userId: string,
    tokenAmount: number,
  ): Promise<{
    wallet_address: string;
    token_amount: number;
    tx_hash: string | null;
    new_balance: number;
    transaction_id: string;
  }> {
    // auto-create wallet if user somehow doesn't have one yet
    let wallet = await this.findByUserId(userId);
    if (!wallet) {
      const { address } = ethers.Wallet.createRandom();
      await this.walletsRepository
        .createQueryBuilder()
        .insert()
        .values({
          user: { id: userId } as User,
          address,
          chain_id: 'sepolia',
          token_balance_cache: 0,
        })
        .orIgnore()
        .execute();
      wallet = await this.findByUserId(userId);
      if (!wallet) throw new InternalServerErrorException('Wallet creation could not be confirmed');
    }

    const onChain = this.blockchainService.isEnabled();
    const txHash = onChain
      ? await this.blockchainService.rewardUser(wallet.address, tokenAmount)
      : null;
    if (onChain && !txHash) {
      throw new ServiceUnavailableException('The on-chain top-up could not be confirmed');
    }
    const chainBalance = txHash ? await this.blockchainService.getBalance(wallet.address) : null;
    const { tx, newBalance } = await this.walletsRepository.manager.transaction(async (manager) => {
      const repo = manager.getRepository(Wallet);
      if (!onChain) {
        await repo.increment({ id: wallet.id }, 'token_balance_cache', tokenAmount);
      } else if (chainBalance !== null) {
        await repo.update(wallet.id, { token_balance_cache: Number(chainBalance) });
      }
      const updated = await repo.findOneByOrFail({ id: wallet.id });
      const credit = await this.tokenTransactionsService.record(
        wallet,
        TokenTransactionType.CREDIT,
        tokenAmount,
        txHash,
        undefined,
        txHash ? 'Top-up (on-chain Sepolia)' : 'Top-up (off-chain simulated)',
        TokenTransactionStatus.SUCCESS,
        manager,
      );
      return { tx: credit, newBalance: updated.token_balance_cache };
    });

    return {
      wallet_address: wallet.address,
      token_amount: tokenAmount,
      tx_hash: txHash,
      new_balance: newBalance,
      transaction_id: tx.id,
    };
  }
}
