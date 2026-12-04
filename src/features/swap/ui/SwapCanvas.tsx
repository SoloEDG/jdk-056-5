import { useEffect, useMemo, useRef } from "react";
import type { ShowPlan } from "../../../shared/document";
import type { SwapPlan } from "../model/types";
import { TimelineContext, frameWithContext } from "../model/timeline";
import { project } from "../../preview/lib/projection";

const phaseColor: Record<string, string> = {
  formation: "#e3efff",
  up: "#8be0c0",
  down: "#f2b487",
  ground: "#7f8db0",
};

/**
 * 换电叠加画布：在原有点阵之上，按飞机身份绘制空中亮点、走廊航迹与地面充电坪。
 * 与主画布共用同一投影，保证回放与下载使用同一组飞机身份。
 */
export function SwapCanvas({
  show,
  swap,
  time,
  top,
}: {
  show: ShowPlan;
  swap: SwapPlan;
  time: number;
  top: boolean;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const timeline = useMemo(() => new TimelineContext(show, swap), [show, swap]);

  useEffect(() => {
    const canvas = ref.current!;
    canvas.width = 900;
    canvas.height = 600;
    const ctx = canvas.getContext("2d")!;
    ctx.clearRect(0, 0, 900, 600);

    const frame = frameWithContext(timeline, time);
    const groundOrigin = project({ x: 0, y: 0, z: 0 }, top);

    // 地面基地与充电坪占位（多行网格，避免机队较大时溢出）
    const perRow = Math.max(8, swap.spec.chargers);
    const cellW = 11;
    const cellH = 13;
    const rows = Math.ceil(Math.max(frame.ground.length, 1) / perRow);
    const boxW = perRow * cellW + 10;
    const boxH = rows * cellH + 10;
    ctx.fillStyle = "rgba(127,141,176,.18)";
    ctx.fillRect(groundOrigin.x - boxW / 2, groundOrigin.y - boxH / 2, boxW, boxH);
    ctx.strokeStyle = "rgba(127,141,176,.5)";
    ctx.strokeRect(groundOrigin.x - boxW / 2, groundOrigin.y - boxH / 2, boxW, boxH);
    frame.ground.forEach((g, index) => {
      const col = index % perRow;
      const row = Math.floor(index / perRow);
      const x = groundOrigin.x - boxW / 2 + 6 + col * cellW;
      const y = groundOrigin.y - boxH / 2 + 6 + row * cellH;
      ctx.fillStyle = g.pad >= 0 ? `hsl(${140 + g.soc * 80},70%,60%)` : "#566088";
      ctx.fillRect(x - 3, y - 5, 6, 10);
    });

    // 每架飞机：地面用小标记，空中用亮点 + 身份编号
    for (const aircraft of frame.aircraft) {
      if (aircraft.phase === "ground") continue;
      const point = project(aircraft.position, top);
      const color = phaseColor[aircraft.phase] ?? phaseColor.formation;
      const halo = ctx.createRadialGradient(point.x, point.y, 0, point.x, point.y, 11);
      halo.addColorStop(0, color + "cc");
      halo.addColorStop(1, color + "00");
      ctx.fillStyle = halo;
      ctx.fillRect(point.x - 11, point.y - 11, 22, 22);
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(point.x, point.y, aircraft.handover ? 3.6 : 2.7, 0, Math.PI * 2);
      ctx.fill();
      // 身份编号（仅走廊/交接机标注，避免点阵过密）
      if (aircraft.phase !== "formation" || aircraft.handover) {
        ctx.fillStyle = "#9fb0d8";
        ctx.font = "9px IBM Plex Mono, monospace";
        ctx.fillText(String(aircraft.id), point.x + 5, point.y - 5);
      }
    }

    // 活动交接高亮环
    for (const slot of frame.activeHandovers) {
      const occupantId = frame.occupants[slot];
      const occupant = frame.aircraft.find((a) => a.id === occupantId);
      if (!occupant) continue;
      const point = project(occupant.position, top);
      ctx.strokeStyle = "rgba(255,210,120,.9)";
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(point.x, point.y, 9, 0, Math.PI * 2);
      ctx.stroke();
    }
  }, [timeline, time, top]);

  return <canvas ref={ref} aria-label="换电轮换叠加层" className="swap-overlay" />;
}
