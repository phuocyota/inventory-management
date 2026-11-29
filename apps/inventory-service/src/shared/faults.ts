/**
 * Điểm chèn lỗi cho test rollback (case 5, 12). Production không đăng ký điểm nào → no-op.
 */
export class FaultInjector {
  private readonly points = new Map<string, () => Error>();

  hit(name: string): void {
    const make = this.points.get(name);
    if (make) throw make();
  }

  set(name: string, make: () => Error = () => new Error('fault injected: ' + name)): void {
    this.points.set(name, make);
  }

  clear(): void {
    this.points.clear();
  }
}
