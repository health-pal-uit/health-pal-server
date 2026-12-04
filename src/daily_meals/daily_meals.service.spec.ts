import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { DailyLogsService } from 'src/daily_logs/daily_logs.service';
import { DailyLog } from 'src/daily_logs/entities/daily_log.entity';
import { MealType } from 'src/helpers/enums/meal-type.enum';
import { Meal } from 'src/meals/entities/meal.entity';
import { Repository } from 'typeorm';
import { DailyMealsService } from './daily_meals.service';
import { DailyMeal } from './entities/daily_meal.entity';

describe('DailyMealsService portion updates', () => {
  const userId = 'owner';
  const logId = 'daily-log';
  const mealId = 'logged-meal';
  const savedNutrition = {
    total_kcal: 200,
    total_protein_gr: 10,
    total_fat_gr: 4,
    total_carbs_gr: 30,
    total_fiber_gr: 3,
  };
  const doubledNutrition = {
    total_kcal: 400,
    total_protein_gr: 20,
    total_fat_gr: 8,
    total_carbs_gr: 60,
    total_fiber_gr: 6,
  };
  let entry: DailyMeal;
  let lookup: jest.Mock;
  let saveMeal: jest.Mock;
  let saveLog: jest.Mock;
  let service: DailyMealsService;

  beforeEach(() => {
    const linkedMeal = {
      kcal_per_100gr: 200,
      protein_per_100gr: 10,
      fat_per_100gr: 4,
      carbs_per_100gr: 30,
      fiber_per_100gr: 3,
      serving_gr: 100,
    };
    entry = {
      id: mealId,
      daily_log: { id: logId, user: { id: userId } },
      meal: linkedMeal,
      quantity_kg: 0.1,
      ...savedNutrition,
    } as DailyMeal;

    lookup = jest.fn(async () => entry);
    saveMeal = jest.fn(async (meal) => meal);
    saveLog = jest.fn(async (log) => log);
    const logs = {
      findOne: jest.fn(async () => ({
        id: logId,
        daily_ingres: [savedNutrition],
        daily_meals: [entry],
        total_kcal_burned: 20,
      })),
      save: saveLog,
    };
    const transaction = jest.fn(async (run) =>
      run({
        getRepository: (entity) =>
          entity === DailyLog ? logs : { findOne: lookup, save: saveMeal },
      }),
    );
    const meals = { findOne: lookup, manager: { transaction } };
    const logRepository = logs as unknown as Repository<DailyLog>;
    service = new DailyMealsService(
      meals as unknown as Repository<DailyMeal>,
      logRepository,
      {} as Repository<Meal>,
      new DailyLogsService(logRepository),
    );
  });

  it('updates the weight, all five nutrition totals and the daily log aggregate', async () => {
    const updated = await service.updateOneOwned(mealId, { quantity_kg: 0.2 }, userId);

    expect(updated).toMatchObject({ quantity_kg: 0.2, serving: null, ...doubledNutrition });
    expect(saveMeal).toHaveBeenCalledWith(updated);
    expect(saveLog).toHaveBeenCalledWith(
      expect.objectContaining({
        total_kcal_eaten: 600,
        total_protein_gr: 30,
        total_fat_gr: 12,
        total_carbs_gr: 90,
        total_fiber_gr: 9,
        total_kcal_burned: 20,
      }),
    );
    expect(saveMeal.mock.invocationCallOrder[0]).toBeLessThan(saveLog.mock.invocationCallOrder[0]);
  });

  it('updates an older serving-based row and corrects stale catalogue nutrition', async () => {
    Object.assign(entry, { quantity_kg: null, serving: 1, total_kcal: 999 });

    const updated = await service.updateOneOwned(mealId, { quantity_kg: 0.2 }, userId);

    expect(updated).toMatchObject({ quantity_kg: 0.2, serving: null, ...doubledNutrition });
  });

  it('scales custom nutrition when there is no linked catalogue meal', async () => {
    Object.assign(entry, { meal: null });

    const updated = await service.updateOneOwned(mealId, { quantity_kg: 0.2 }, userId);

    expect(updated).toMatchObject(doubledNutrition);
  });

  it('keeps nutrition on a meal-type-only update', async () => {
    const updated = await service.updateOneOwned(mealId, { meal_type: MealType.DINNER }, userId);

    expect(updated).toMatchObject({ meal_type: MealType.DINNER, ...savedNutrition });
  });

  it.each([0, -0.1, Infinity, NaN])('rejects invalid weights (%s) before saving', async (weight) => {
    await expect(service.updateOneOwned(mealId, { quantity_kg: weight }, userId)).rejects.toThrow(
      BadRequestException,
    );
    expect(saveMeal).not.toHaveBeenCalled();
    expect(saveLog).not.toHaveBeenCalled();
  });

  it('rejects a custom meal edit when its previous weight is unknown', async () => {
    Object.assign(entry, { meal: null, quantity_kg: null });

    await expect(service.updateOneOwned(mealId, { quantity_kg: 0.2 }, userId)).rejects.toThrow(
      BadRequestException,
    );
    expect(saveMeal).not.toHaveBeenCalled();
    expect(saveLog).not.toHaveBeenCalled();
  });

  it('rejects edits from another user before saving', async () => {
    await expect(service.updateOneOwned(mealId, { quantity_kg: 0.2 }, 'other')).rejects.toThrow(
      ForbiddenException,
    );
    expect(saveMeal).not.toHaveBeenCalled();
  });
});
