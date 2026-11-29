import type { Clock } from '../../src/shared/clock.js';

/** Đồng hồ giả cho job nền: đứng yên cho tới khi advance/set. */
export class FakeClock implements Clock {
  private t: number;
  constructor(start: Date = new Date()) {
    this.t = start.getTime();
  }
  now(): Date {
    return new Date(this.t);
  }
  advance(ms: number): this {
    this.t += ms;
    return this;
  }
  set(d: Date): this {
    this.t = d.getTime();
    return this;
  }
}
