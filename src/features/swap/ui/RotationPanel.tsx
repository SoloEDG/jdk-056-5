import type { SwapPlan } from "../model/types";
import { summarizeGaps } from "../model/config";

const reasonLabel: Record<string, string> = {
  deadline: "来不及交接",
  protected: "关键窗口锁定",
  corridor: "起降通道不足",
  reserve: "可用飞机不足",
  charger: "充电坪不足",
  energy: "电量缺口",
};

export function RotationPanel({
  swap,
  time,
  seek,
}: {
  swap: SwapPlan;
  time: number;
  seek: (time: number) => void;
}) {
  const gaps = summarizeGaps(swap);
  const check = swap.checks;

  return (
    <section>
      <h2>
        轮换计划
        <span className={swap.feasible ? "success" : "warning"}>
          {swap.feasible ? "全程可行" : `${gaps.unscheduledSlots} 灯点缺口`}
        </span>
      </h2>

      <dl>
        <div>
          <dt>交接次数</dt>
          <dd data-testid="swap-count">{swap.events.length}</dd>
        </div>
        <div>
          <dt>走廊峰值 / 容量</dt>
          <dd>
            {check.corridorPeak} / {swap.spec.corridorCapacity}
          </dd>
        </div>
        <div>
          <dt>充电坪峰值 / 容量</dt>
          <dd>
            {check.chargerPeak} / {swap.spec.chargers}
          </dd>
        </div>
        <div>
          <dt>共处最小间距</dt>
          <dd>
            {check.handoverSeparations.length
              ? `${Math.min(...check.handoverSeparations.map((h) => h.min)).toFixed(2)} m`
              : "—"}
          </dd>
        </div>
        <div>
          <dt>电量 / 保护 / 间距违规</dt>
          <dd>
            {check.energyBreaches.length} / {check.protectionBreaches.length} /{" "}
            {check.violations.length}
          </dd>
        </div>
        <div>
          <dt>受影响灯点（重算）</dt>
          <dd>{swap.affectedSlots.length}</dd>
        </div>
      </dl>

      {!swap.feasible && (
        <div className="gap-box">
          <p className="protected-title">最低缺口（资源松绑后仍不足的量）</p>
          <ul>
            {gaps.reserveShortfall > 0 && <li>需增补可用飞机：{gaps.reserveShortfall} 架次</li>}
            {gaps.corridorShortfall > 0 && (
              <li>需增补起降通道峰值：{gaps.corridorShortfall} 条</li>
            )}
            {gaps.chargerShortfall > 0 && <li>需增补充电坪：{gaps.chargerShortfall} 个</li>}
            {gaps.maxEnergyDeficitWh > 0 && (
              <li>
                单机电量最大缺口：{gaps.maxEnergyDeficitWh.toFixed(2)} Wh（总缺口{" "}
                {gaps.totalEnergyDeficitWh.toFixed(2)} Wh）
              </li>
            )}
            {gaps.protectedBlocked > 0 && <li>关键窗口锁定：{gaps.protectedBlocked} 处</li>}
            {gaps.deadlineBlocked > 0 && <li>已过最晚交接时刻：{gaps.deadlineBlocked} 处</li>}
          </ul>
        </div>
      )}

      <p className="protected-title">交接事件（按时间）</p>
      <ol className="handover-list">
        {swap.events.slice(0, 40).map((event, index) => (
          <li
            key={`${event.slot}-${event.ordinal}`}
            className={event.handoverAt <= time && event.landAt >= time ? "current" : ""}
          >
            <button onClick={() => seek(event.handoverAt)}>
              <span className="mono">
                {event.handoverAt.toFixed(1)}s · 灯点 {String(event.slot).padStart(2, "0")}
              </span>
              <span>
                #{event.outAircraft} → #{event.inAircraft}
                {event.stable ? "" : " *"}
              </span>
            </button>
          </li>
        ))}
      </ol>
      {swap.events.length > 40 && <p>另有 {swap.events.length - 40} 条事件未列出</p>}

      {swap.failures.length > 0 && (
        <>
          <p className="protected-title">无法安排的灯点</p>
          <ol className="handover-list">
            {swap.failures.slice(0, 20).map((failure, index) => (
              <li key={`${failure.slot}-${index}`} className="failed">
                <button onClick={() => seek(failure.deadline)}>
                  <span className="mono">
                    灯点 {String(failure.slot).padStart(2, "0")} · 截止{" "}
                    {failure.deadline.toFixed(1)}s
                  </span>
                  <span>{failure.reasons.map((r) => reasonLabel[r]).join("、")}</span>
                </button>
              </li>
            ))}
          </ol>
        </>
      )}
    </section>
  );
}
