// 前端自测量埋点：验收脚本通过 window.__LUGGAGE__ 读取反馈耗时、恢复等待、
// 实时事件环与晚到回执归属。所有环形容量固定，避免整班运行时无限增长。

export interface FeedbackRec {
  n: number;
  iter: number;
  action: string;
  ms: number;
}

export interface RecoveryRec {
  ord: number;
  kind: 'receipt' | 'verify' | 'approval';
  hasReceipt: boolean;
  profileDown: boolean;
  ms: number;
  tag?: string;
  at: number;
}

export interface EventRec {
  type: string;
  recvAt: number;
  [key: string]: unknown;
}

interface RecoveryMark {
  t0: number;
  kind: 'receipt' | 'verify' | 'approval';
  hasReceipt: boolean;
  tag?: string;
}

const FEEDBACK_CAP = 1200;
const RECOVERY_CAP = 400;
const EVENT_CAP = 300;

class LuggageMetrics {
  feedback: FeedbackRec[] = [];
  recovery: RecoveryRec[] = [];
  events: EventRec[] = [];
  receipts: Record<string, { code: string; sessionId: string; commandId?: string; lockerId?: string; at: number }> = {};
  lastJourney: { sessionId: string; lockerId: string; touchId: string; at: number } | null = null;
  iter = 0;
  profileDown = false;
  private fbSeq = 0;
  private recSeq = 0;
  private recoveryMark: RecoveryMark | null = null;

  setIter(i: number) {
    this.iter = i;
  }

  setLastJourney(j: { sessionId: string; lockerId: string; touchId: string }) {
    this.lastJourney = { ...j, at: Date.now() };
  }

  setProfileDown(v: boolean) {
    this.profileDown = v;
  }

  // 在点击处理函数最开始调用；下一帧（含即时反馈的提交与绘制）记录耗时
  click(action: string): number {
    const t0 = performance.now();
    requestAnimationFrame(() => {
      const ms = Math.round((performance.now() - t0) * 100) / 100;
      this.feedback.push({ n: ++this.fbSeq, iter: this.iter, action, ms });
      if (this.feedback.length > FEEDBACK_CAP) {
        this.feedback.splice(0, this.feedback.length - FEEDBACK_CAP);
      }
    });
    return t0;
  }

  startRecovery(mark: Omit<RecoveryMark, 't0'> & { t0?: number }) {
    this.recoveryMark = { t0: mark.t0 ?? performance.now(), kind: mark.kind, hasReceipt: mark.hasReceipt, tag: mark.tag };
  }

  // 恢复工作区首次可操作时调用，返回本次等待毫秒
  consumeRecovery(hasReceipt: boolean): number | null {
    const mark = this.recoveryMark;
    if (!mark) return null;
    this.recoveryMark = null;
    const ms = Math.round((performance.now() - mark.t0) * 100) / 100;
    this.recovery.push({
      ord: ++this.recSeq,
      kind: mark.kind,
      hasReceipt,
      profileDown: this.profileDown,
      ms,
      tag: mark.tag,
      at: Date.now(),
    });
    if (this.recovery.length > RECOVERY_CAP) this.recovery.splice(0, this.recovery.length - RECOVERY_CAP);
    return ms;
  }

  pushEvent(e: Record<string, unknown>) {
    const rec: EventRec = { ...(e as EventRec), recvAt: Date.now() };
    this.events.push(rec);
    if (this.events.length > EVENT_CAP) this.events.splice(0, this.events.length - EVENT_CAP);
    if (e.type === 'receipt.issued' && e.receipt) {
      const r = e.receipt as any;
      this.receipts[r.sessionId] = {
        code: r.code,
        sessionId: r.sessionId,
        commandId: r.commandId ?? undefined,
        lockerId: (e.locker as any)?.id ?? r.lockerId,
        at: Date.now(),
      };
    }
  }

  snapshot() {
    return {
      feedback: this.feedback,
      recovery: this.recovery,
      events: this.events.slice(-120),
      receipts: this.receipts,
      lastJourney: this.lastJourney,
      iter: this.iter,
      profileDown: this.profileDown,
    };
  }
}

export const metrics = new LuggageMetrics();

if (typeof window !== 'undefined') {
  (window as unknown as { __LUGGAGE__: LuggageMetrics }).__LUGGAGE__ = metrics;
}
