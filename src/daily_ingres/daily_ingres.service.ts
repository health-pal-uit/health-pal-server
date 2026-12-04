import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { CreateDailyIngreDto } from './dto/create-daily_ingre.dto';
import { UpdateDailyIngreDto } from './dto/update-daily_ingre.dto';
import { InjectRepository } from '@nestjs/typeorm';
import { DailyIngre } from './entities/daily_ingre.entity';
import { DeleteResult, Repository } from 'typeorm';
import { DailyLog } from 'src/daily_logs/entities/daily_log.entity';
import { Ingredient } from 'src/ingredients/entities/ingredient.entity';
import { DailyLogsService } from 'src/daily_logs/daily_logs.service';

@Injectable()
export class DailyIngresService {
  constructor(
    @InjectRepository(DailyIngre) private dailyIngreRepository: Repository<DailyIngre>,
    @InjectRepository(DailyLog) private dailyLogRepository: Repository<DailyLog>,
    @InjectRepository(Ingredient) private ingredientRepository: Repository<Ingredient>,
    private dailyLogsService: DailyLogsService,
  ) {}

  async findAllByUser(
    userId: string,
    page = 1,
    limit = 10,
  ): Promise<{ data: DailyIngre[]; total: number; page: number; limit: number }> {
    const [data, total] = await this.dailyIngreRepository.findAndCount({
      where: { daily_log: { user: { id: userId } } },
      skip: (page - 1) * limit,
      take: limit,
      order: { logged_at: 'DESC' },
    });
    return { data, total, page, limit };
  }
  // will implement create many daily ingredients at once later

  async createMany(
    createDailyIngreDtos: CreateDailyIngreDto[],
    userId: string,
  ): Promise<DailyIngre[]> {
    const dailyIngreList: DailyIngre[] = [];
    for (const dto of createDailyIngreDtos) {
      const dailyIngre = await this.create(dto, userId);
      dailyIngreList.push(dailyIngre);
    }
    return dailyIngreList;
  }

  async create(createDailyIngreDto: CreateDailyIngreDto, userId: string): Promise<DailyIngre> {
    const ingredient = await this.ingredientRepository.findOne({
      where: { id: createDailyIngreDto.ingredient_id },
    });
    const dailyLog = await this.dailyLogsService.getOrCreateDailyLog(
      userId,
      createDailyIngreDto.logged_at ?? new Date(),
    );
    if (!ingredient) {
      throw new Error('Ingredient not found');
    }
    if (!dailyLog) {
      throw new Error('Daily log not found');
    }
    const payload: CreateDailyIngreDto = {
      ...createDailyIngreDto,
      ...this.portionNutrition(ingredient, createDailyIngreDto.quantity_kg),
      logged_at: createDailyIngreDto.logged_at ?? new Date(),
    };
    const dailyIngre = this.dailyIngreRepository.create({
      ...payload,
      ingredient,
      daily_log: dailyLog,
    });
    const saved = await this.dailyIngreRepository.save(dailyIngre);
    await this.dailyLogsService.recalculateDailyLogMacros(dailyLog.id);
    return saved;
  }

  async findAll(
    page = 1,
    limit = 10,
  ): Promise<{ data: DailyIngre[]; total: number; page: number; limit: number }> {
    const [data, total] = await this.dailyIngreRepository.findAndCount({
      skip: (page - 1) * limit,
      take: limit,
      order: { logged_at: 'DESC' },
    });
    return { data, total, page, limit };
  }

  async findOneOwned(id: string, userId: string): Promise<DailyIngre> {
    const entry = await this.dailyIngreRepository.findOne({
      where: { id, daily_log: { user: { id: userId } } },
      relations: { daily_log: true, ingredient: true },
    });
    if (!entry) {
      throw new ForbiddenException('Access denied');
    }
    return entry;
  }

  async updateOneOwned(id: string, updateDailyIngreDto: UpdateDailyIngreDto, userId: string) {
    const { ingredient_id, daily_log_id, ...patch } = updateDailyIngreDto;
    if (ingredient_id != null || daily_log_id != null) {
      throw new BadRequestException('The ingredient and diary for a logged entry are fixed');
    }
    const quantityKg = patch.quantity_kg;
    if (quantityKg !== undefined && (!Number.isFinite(quantityKg) || quantityKg <= 0)) {
      throw new BadRequestException('Ingredient weight must be greater than zero');
    }

    return this.mutateOwned(id, userId, async (entries, entry) => {
      Object.assign(entry, patch);
      if (quantityKg !== undefined) {
        if (!entry.ingredient) {
          throw new BadRequestException('The logged ingredient has no catalogue entry');
        }
        Object.assign(entry, this.portionNutrition(entry.ingredient, quantityKg));
      }
      return entries.save(entry);
    });
  }

  async removeOwned(id: string, userId: string): Promise<DeleteResult> {
    return this.mutateOwned(id, userId, (entries, entry) => entries.delete(entry.id));
  }

  private async mutateOwned<T>(
    id: string,
    userId: string,
    mutate: (entries: Repository<DailyIngre>, entry: DailyIngre) => Promise<T>,
  ): Promise<T> {
    const ownedEntry = await this.findOneOwned(id, userId);
    const dailyLogId = ownedEntry.daily_log.id;

    return this.dailyIngreRepository.manager.transaction(async (manager) => {
      const logs = manager.getRepository(DailyLog);
      // Match the meal update lock so edits to the same day's totals serialize.
      await logs.findOne({ where: { id: dailyLogId }, lock: { mode: 'pessimistic_write' } });
      const entries = manager.getRepository(DailyIngre);
      const entry = await entries.findOne({
        where: { id, daily_log: { id: dailyLogId, user: { id: userId } } },
        relations: { ingredient: true, daily_log: true },
      });
      if (!entry) {
        throw new ForbiddenException('Access denied');
      }
      const result = await mutate(entries, entry);
      await this.dailyLogsService.recalculateDailyLogMacros(dailyLogId, logs);
      return result;
    });
  }

  private portionNutrition(ingredient: Ingredient, quantityKg: number) {
    const portionsOf100Grams = quantityKg * 10;
    return {
      total_kcal: (ingredient.kcal_per_100gr ?? 0) * portionsOf100Grams,
      total_protein_gr: (ingredient.protein_per_100gr ?? 0) * portionsOf100Grams,
      total_fat_gr: (ingredient.fat_per_100gr ?? 0) * portionsOf100Grams,
      total_carbs_gr: (ingredient.carbs_per_100gr ?? 0) * portionsOf100Grams,
      total_fiber_gr: (ingredient.fiber_per_100gr ?? 0) * portionsOf100Grams,
    };
  }
}
