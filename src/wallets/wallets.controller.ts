import { Body, Controller, Get, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { WalletsService } from './wallets.service';
import { BlockchainService } from 'src/blockchain/blockchain.service';
import { TokenTransactionsService } from 'src/token_transactions/token_transactions.service';
import { SupabaseGuard } from 'src/auth/guards/supabase/supabase.guard';
import { CurrentUser } from 'src/helpers/decorators/current-user.decorator';
import type { ReqUserType } from 'src/auth/types/req.type';
import { TopupDto } from './dto/topup.dto';

@ApiTags('wallets')
@ApiBearerAuth()
@Controller('wallets')
export class WalletsController {
  constructor(
    private readonly walletsService: WalletsService,
    private readonly blockchainService: BlockchainService,
    private readonly tokenTransactionsService: TokenTransactionsService,
  ) {}

  @Get('balance')
  @UseGuards(SupabaseGuard)
  @ApiOperation({ summary: 'Get current user token balance' })
  @ApiResponse({ status: 200, description: 'Returns wallet address and token balance' })
  async getMyBalance(@CurrentUser() user: ReqUserType) {
    const wallet = await this.walletsService.findByUserId(user.id);
    if (!wallet) {
      return { address: null, balance: '0', balance_cache: 0 };
    }

    const onChainBalance = await this.blockchainService.getBalance(wallet.address);
    if (onChainBalance === null) {
      return {
        address: wallet.address,
        balance: String(wallet.token_balance_cache),
        balance_cache: wallet.token_balance_cache,
      };
    }
    const parsed = parseFloat(onChainBalance);
    if (parsed !== wallet.token_balance_cache) {
      await this.walletsService.updateBalanceCache(wallet.id, parsed);
    }

    return { address: wallet.address, balance: onChainBalance, balance_cache: parsed };
  }

  @Post('topup')
  @UseGuards(SupabaseGuard)
  @ApiOperation({
    summary: 'Top-up HPT tokens (simulated)',
    description:
      'Simulated top-up: mints the requested HPT amount to the user wallet on Sepolia. ' +
      'Falls back to off-chain balance update when blockchain is not configured.',
  })
  @ApiResponse({
    status: 201,
    description: 'Top-up successful — returns new balance and transaction details',
  })
  async topup(@CurrentUser() user: ReqUserType, @Body() dto: TopupDto) {
    return this.walletsService.topup(user.id, dto.token_amount);
  }

  @Get('transactions')
  @UseGuards(SupabaseGuard)
  @ApiOperation({ summary: 'Get current user token transaction history' })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiResponse({ status: 200, description: 'Returns paginated transaction history' })
  async getMyTransactions(
    @CurrentUser() user: ReqUserType,
    @Query('page') page: number = 1,
    @Query('limit') limit: number = 20,
  ) {
    return this.tokenTransactionsService.findByUserId(user.id, page, limit);
  }
}
