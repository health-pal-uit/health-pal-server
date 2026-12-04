import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import {
  TokenTransaction,
  TokenTransactionStatus,
  TokenTransactionType,
} from './entities/token_transaction.entity';
import { Wallet } from 'src/wallets/entities/wallet.entity';

@Injectable()
export class TokenTransactionsService {
  constructor(
    @InjectRepository(TokenTransaction)
    private repo: Repository<TokenTransaction>,
  ) {}

  async record(
    wallet: Wallet,
    type: TokenTransactionType,
    amount: number,
    txHash: string | null,
    referenceId?: string,
    note?: string,
    statusOverride?: TokenTransactionStatus,
    manager?: EntityManager,
  ): Promise<TokenTransaction> {
    const status =
      statusOverride ?? (txHash ? TokenTransactionStatus.SUCCESS : TokenTransactionStatus.FAILED);
    const repo = manager ? manager.getRepository(TokenTransaction) : this.repo;
    const tx = repo.create({
      wallet,
      type,
      amount,
      tx_hash: txHash,
      status,
      reference_id: referenceId ?? null,
      note: note ?? null,
    });
    return repo.save(tx);
  }

  async findByUserId(
    userId: string,
    page: number = 1,
    limit: number = 20,
  ): Promise<{ data: TokenTransaction[]; total: number; page: number; limit: number }> {
    const skip = (page - 1) * limit;
    const [data, total] = await this.repo.findAndCount({
      where: { wallet: { user: { id: userId } } },
      order: { created_at: 'DESC' },
      skip,
      take: limit,
    });
    return { data, total, page, limit };
  }
}
