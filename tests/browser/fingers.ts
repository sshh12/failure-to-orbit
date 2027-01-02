import type { CDPSession, Page } from '@playwright/test';

/** Fingers as the browser gets them from a screen: each with its own place, together or apart. */
export class Fingers {
  private constructor(
    private readonly page: Page,
    private readonly cdp: CDPSession,
  ) {}
  private readonly on = new Map<number, { x: number; y: number }>();
  static async of(page: Page): Promise<Fingers> {
    return new Fingers(page, await page.context().newCDPSession(page));
  }
  private send(type: 'touchStart' | 'touchMove' | 'touchEnd'): Promise<unknown> {
    return this.cdp.send('Input.dispatchTouchEvent', { type, touchPoints: [...this.on].map(([id, p]) => ({ id, ...p })) });
  }
  /** The middle of a control where it is drawn. */
  async at(slot: string): Promise<{ x: number; y: number }> {
    const box = await this.page.locator(`.glass [data-slot="${slot}"]`).boundingBox();
    if (!box) throw new Error(`there is no ${slot} on the glass`);
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  }
  isDown = (id: number): boolean => this.on.has(id);
  async down(id: number, p: { x: number; y: number }): Promise<void> {
    this.on.set(id, { ...p });
    await this.send('touchStart');
  }
  async to(id: number, p: { x: number; y: number }, steps = 1): Promise<void> {
    const from = this.on.get(id)!;
    for (let i = 1; i <= steps; i++) {
      this.on.set(id, { x: from.x + ((p.x - from.x) * i) / steps, y: from.y + ((p.y - from.y) * i) / steps });
      await this.send('touchMove');
    }
  }
  async up(id: number): Promise<void> {
    if (this.on.delete(id)) await this.send('touchEnd');
  }
  async tap(id: number, p: { x: number; y: number }, ms = 70): Promise<void> {
    await this.down(id, p);
    await this.page.waitForTimeout(ms);
    await this.up(id);
  }
}
