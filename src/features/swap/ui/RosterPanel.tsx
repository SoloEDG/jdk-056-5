import { useMemo } from "react";
import type { SwapPlan } from "../model/types";
import { TimelineContext, frameWithContext } from "../model/timeline";
import type { ShowPlan } from "../../../shared/document";

const phaseLabel: Record<string, string> = {
  formation: "值守",
  up: "上行",
  down: "下行",
  ground: "地面",
};

export function RosterPanel({
  show,
  swap,
  time,
}: {
  show: ShowPlan;
  swap: SwapPlan;
  time: number;
}) {
  const timeline = useMemo(() => new TimelineContext(show, swap), [show, swap]);
  const frame = frameWithContext(timeline, time);
  const byId = new Map(frame.aircraft.map((a) => [a.id, a]));

  return (
    <section>
      <h2>
        机队名册
        <span className="mono">
          {show.count} 主机 + {swap.spec.reserveCount} 备用
        </span>
      </h2>
      <div className="roster-grid">
        {swap.aircraft.map((aircraft) => {
          const live = byId.get(aircraft.id);
          const soc = live ? live.soc : aircraft.finalSocWh / aircraft.batteryWh;
          const phase = live?.phase ?? "ground";
          const low = soc < 0.18;
          return (
            <div
              key={aircraft.id}
              className={`roster-item ${phase} ${low ? "low" : ""}`}
              title={`#${aircraft.id} ${aircraft.role === "primary" ? "主机" : "备用机"} · ${phaseLabel[phase]}`}
            >
              <span className="mono roster-id">#{String(aircraft.id).padStart(2, "0")}</span>
              <span className="roster-role">{aircraft.role === "primary" ? "主" : "备"}</span>
              <span className="roster-soc" style={{ height: `${Math.round(soc * 100)}%` }} />
              <span className="mono roster-pct">{Math.round(soc * 100)}%</span>
            </div>
          );
        })}
      </div>
      <p>共 {swap.aircraft.length} 个固定身份；色块高度为当前电量，红框为低电量。</p>
    </section>
  );
}
