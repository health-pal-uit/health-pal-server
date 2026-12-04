import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Repository } from 'typeorm';
import { DailyLogsService } from 'src/daily_logs/daily_logs.service';
import { DailyLog } from 'src/daily_logs/entities/daily_log.entity';
import { MealType } from 'src/helpers/enums/meal-type.enum';
import { Ingredient } from 'src/ingredients/entities/ingredient.entity';
import { DailyIngresService } from './daily_ingres.service';
import { DailyIngre } from './entities/daily_ingre.entity';

describe('DailyIngresService diary mutations', () => {
  const id = 'ingredient-entry';
  const userId = 'owner';
  const logId = 'today';
  const mealNutrition = {
    total_kcal: 200,
    total_protein_gr: 7,
    total_fat_gr: 2,
    total_carbs_gr: 24,
    total_fiber_gr: 1,
  };
  const ingredient = {
    kcal_per_100gr: 120,
    protein_per_100gr: 10,
    fat_per_100gr: 4,
    carbs_per_100gr: 8,
    fiber_per_100gr: 3,
  } as Ingredient;
  let entry: DailyIngre | null;
  let ownedLookup: jest.Mock;
  let lockedLookup: jest.Mock;
  let saveEntry: jest.Mock;
  let deleteEntry: jest.Mock;
  let findLog: jest.Mock;
  let saveLog: jest.Mock;
  let service: DailyIngresService;

  beforeEach(() => {
    entry = {
      id,
      daily_log: { id: logId },
      ingredient,
      meal_type: MealType.LUNCH,
      quantity_kg: 0.1,
      total_kcal: 120,
      total_protein_gr: 10,
      total_fat_gr: 4,
      total_carbs_gr: 8,
      total_fiber_gr: 3,
    } as DailyIngre;
    ownedLookup = jest.fn(async ({ where }) =>
      where.id === id && where.daily_log.user.id === userId ? entry : null,
    );
    lockedLookup = jest.fn(async ({ where }) =>
      where.id === id && where.daily_log.id === logId && where.daily_log.user.id === userId
        ? entry
        : null,
    );
    saveEntry = jest.fn(async (updated: DailyIngre) => updated);
    deleteEntry = jest.fn(async () => {
      entry = null;
      return { raw: [], affected: 1 };
    });
    findLog = jest.fn(async () => ({
      id: logId,
      daily_ingres: entry ? [entry] : [],
      daily_meals: [mealNutrition],
    }));
    saveLog = jest.fn(async (log: DailyLog) => log);
    const logs = { findOne: findLog, save: saveLog } as unknown as Repository<DailyLog>;
    const entries = {
      findOne: lockedLookup,
      save: saveEntry,
      delete: deleteEntry,
    };
    const transaction = jest.fn(async (run) =>
      run({ getRepository: (entity) => (entity === DailyLog ? logs : entries) }),
    );
    const repository = { findOne: ownedLookup, manager: { transaction } };
    service = new DailyIngresService(
      repository as unknown as Repository<DailyIngre>,
      logs,
      {} as Repository<Ingredient>,
      new DailyLogsService(logs),
    );
  });

  it('scales the entry from catalogue values and refreshes all five daily totals', async () => {
    const result = await service.updateOneOwned(id, { quantity_kg: 0.2 }, userId);

    expect(result).toMatchObject({
      quantity_kg: 0.2,
      total_kcal: 240,
      total_protein_gr: 20,
      total_fat_gr: 8,
      total_carbs_gr: 16,
      total_fiber_gr: 6,
    });
    expect(findLog).toHaveBeenNthCalledWith(1, {
      where: { id: logId },
      lock: { mode: 'pessimistic_write' },
    });
    expect(saveLog).toHaveBeenCalledWith(
      expect.objectContaining({
        total_kcal_eaten: 440,
        total_protein_gr: 27,
        total_fat_gr: 10,
        total_carbs_gr: 40,
        total_fiber_gr: 7,
      }),
    );
  });

  it('deletes the ingredient and leaves the meal in the daily totals', async () => {
    await expect(service.removeOwned(id, userId)).resolves.toMatchObject({ affected: 1 });
    expect(deleteEntry).toHaveBeenCalledWith(id);
    const { total_kcal, ...macros } = mealNutrition;
    expect(saveLog).toHaveBeenCalledWith(
      expect.objectContaining({ total_kcal_eaten: total_kcal, ...macros }),
    );
  });

  it('keeps the stored nutrition on a meal-type-only update', async () => {
    const result = await service.updateOneOwned(id, { meal_type: MealType.DINNER }, userId);
    expect(result).toMatchObject({ meal_type: MealType.DINNER, total_kcal: 120 });
  });

  it('rejects changes to rows belonging to another account', async () => {
    await expect(service.updateOneOwned(id, { quantity_kg: 0.2 }, 'other')).rejects.toThrow(
      ForbiddenException,
    );
    await expect(service.removeOwned(id, 'other')).rejects.toThrow(ForbiddenException);
    expect(saveEntry).not.toHaveBeenCalled();
    expect(deleteEntry).not.toHaveBeenCalled();
    expect(saveLog).not.toHaveBeenCalled();
  });

  it('rejects zero weight before saving or refreshing totals', async () => {
    await expect(service.updateOneOwned(id, { quantity_kg: 0 }, userId)).rejects.toThrow(
      BadRequestException,
    );
    expect(saveEntry).not.toHaveBeenCalled();
    expect(saveLog).not.toHaveBeenCalled();
  });
});
