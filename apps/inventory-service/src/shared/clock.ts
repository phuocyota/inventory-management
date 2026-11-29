/** Nguồn thời gian cho job nền (test thay bằng FakeClock). */
export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };
