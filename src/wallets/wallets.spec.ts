import { ServiceUnavailableException } from '@nestjs/common';
import { Repository } from 'typeorm';
import { BlockchainService } from 'src/blockchain/blockchain.service';
import { TokenTransactionsService } from 'src/token_transactions/token_transactions.service';
import {
  TokenTransactionStatus,
  TokenTransactionType,
} from 'src/token_transactions/entities/token_transaction.entity';
import { ReqUserType } from 'src/auth/types/req.type';
import { Wallet } from './entities/wallet.entity';
import { WalletsController } from './wallets.controller';
import { WalletsService } from './wallets.service';

describe('Wallet top-up and read-back', () => {
  const user = { id: 'test-user' } as ReqUserType;
  const wallet = { id: 'wallet', address: 'test-address', token_balance_cache: 0 };
  const transactions: { amount: number; hash: string | null }[] = [];
  const repo = {
    findOne: jest.fn(async () => ({ ...wallet })),
    findOneByOrFail: jest.fn(async () => ({ ...wallet })),
    update: jest.fn(async (_id, values) => Object.assign(wallet, values)),
    increment: jest.fn(async (_where, _property, amount: number) => {
      wallet.token_balance_cache += amount;
    }),
  };
  const manager = { getRepository: jest.fn(() => repo) };
  const transaction = jest.fn(async (action) => {
    const previousBalance = wallet.token_balance_cache;
    const previousLength = transactions.length;
    try {
      return await action(manager);
    } catch (error) {
      wallet.token_balance_cache = previousBalance;
      transactions.length = previousLength;
      throw error;
    }
  });
  const chain = { isEnabled: jest.fn(), rewardUser: jest.fn(), getBalance: jest.fn() };
  const history = {
    record: jest.fn(async (_wallet, _type, amount, hash) => {
      transactions.push({ amount, hash });
      return { id: `credit-${transactions.length}` };
    }),
    findByUserId: jest.fn(async () => ({ data: [...transactions] })),
  };
  const blockchain = chain as unknown as BlockchainService;
  const tokenTransactions = history as unknown as TokenTransactionsService;
  const service = new WalletsService(
    { ...repo, manager: { transaction } } as unknown as Repository<Wallet>,
    blockchain,
    tokenTransactions,
  );
  const controller = new WalletsController(service, blockchain, tokenTransactions);

  beforeEach(() => {
    jest.clearAllMocks();
    wallet.token_balance_cache = 0;
    transactions.length = 0;
    chain.isEnabled.mockReturnValue(false);
    chain.rewardUser.mockResolvedValue(null);
    chain.getBalance.mockResolvedValue(null);
  });

  it('keeps the simulated credits and transaction history after repeated balance reads', async () => {
    expect(await controller.topup(user, { token_amount: 1 })).toMatchObject({
      new_balance: 1,
      tx_hash: null,
    });
    expect(await controller.topup(user, { token_amount: 2 })).toMatchObject({
      new_balance: 3,
      tx_hash: null,
    });
    for (let index = 0; index < 2; index++) {
      expect(await controller.getMyBalance(user)).toMatchObject({ balance: '3', balance_cache: 3 });
    }
    expect(await controller.getMyTransactions(user)).toEqual({
      data: [
        { amount: 1, hash: null },
        { amount: 2, hash: null },
      ],
    });
    expect(chain.rewardUser).not.toHaveBeenCalled();
    expect(repo.update).not.toHaveBeenCalled();
    expect(history.record).toHaveBeenLastCalledWith(
      expect.anything(),
      TokenTransactionType.CREDIT,
      2,
      null,
      undefined,
      expect.any(String),
      TokenTransactionStatus.SUCCESS,
      manager,
    );
  });

  it('keeps the cache during a failed RPC read and syncs a real on-chain zero', async () => {
    wallet.token_balance_cache = 5;
    chain.isEnabled.mockReturnValue(true);
    expect(await controller.getMyBalance(user)).toMatchObject({ balance: '5' });
    expect(repo.update).not.toHaveBeenCalled();
    chain.getBalance.mockResolvedValue('0');
    expect(await controller.getMyBalance(user)).toMatchObject({ balance: '0', balance_cache: 0 });
    expect(wallet.token_balance_cache).toBe(0);
  });

  it('records one confirmed mint even if the subsequent chain read is unavailable', async () => {
    wallet.token_balance_cache = 5;
    chain.isEnabled.mockReturnValue(true);
    chain.rewardUser.mockResolvedValue('verified-transaction');
    expect(await controller.topup(user, { token_amount: 2 })).toMatchObject({
      new_balance: 5,
      tx_hash: 'verified-transaction',
    });
    expect(transactions).toEqual([{ amount: 2, hash: 'verified-transaction' }]);
    chain.getBalance.mockResolvedValue('7');
    expect(await controller.getMyBalance(user)).toMatchObject({ balance: '7' });
  });

  it('does not log an unconfirmed blockchain top-up as a simulated success', async () => {
    chain.isEnabled.mockReturnValue(true);
    await expect(controller.topup(user, { token_amount: 1 })).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(history.record).not.toHaveBeenCalled();
    expect(wallet.token_balance_cache).toBe(0);
  });

  it('rolls back a simulated credit when storing the history fails', async () => {
    history.record.mockRejectedValueOnce(new Error('Fixture DB write error'));
    await expect(controller.topup(user, { token_amount: 1 })).rejects.toThrow(
      'Fixture DB write error',
    );
    expect((await controller.getMyBalance(user)).balance).toBe('0');
    expect(transactions).toEqual([]);
  });
});
