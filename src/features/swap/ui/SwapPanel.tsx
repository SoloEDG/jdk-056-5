import type { SwapSpec } from "../model/types";

function Slider({
  label,
  value,
  min,
  max,
  step,
  unit,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  unit: string;
  onChange: (value: number) => void;
}) {
  return (
    <label>
      {label} <output>{value} {unit}</output>
      <input
        aria-label={label}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => onChange(+event.target.value)}
      />
    </label>
  );
}

export function SwapPanel({
  spec,
  formationIds,
  onChange,
}: {
  spec: SwapSpec;
  formationIds: { id: string; name: string }[];
  onChange: (spec: SwapSpec) => void;
}) {
  const set = (patch: Partial<SwapSpec>) => onChange({ ...spec, ...patch });
  const setDefaults = (patch: Partial<SwapSpec["defaults"]>) =>
    onChange({ ...spec, defaults: { ...spec.defaults, ...patch } });

  const toggleProtected = (id: string) => {
    const protectedFormationIds = spec.protectedFormationIds.includes(id)
      ? spec.protectedFormationIds.filter((item) => item !== id)
      : [...spec.protectedFormationIds, id];
    set({ protectedFormationIds });
  };

  return (
    <section>
      <h2>
        换电调度
        <span className="mono">{spec.reserveCount} 架备用机</span>
      </h2>

      <Slider
        label="备用机数量"
        value={spec.reserveCount}
        min={1}
        max={60}
        step={1}
        unit="架"
        onChange={(reserveCount) => set({ reserveCount })}
      />
      <Slider
        label="起降走廊容量"
        value={spec.corridorCapacity}
        min={1}
        max={60}
        step={1}
        unit="通道"
        onChange={(corridorCapacity) => set({ corridorCapacity })}
      />
      <Slider
        label="地面充电坪"
        value={spec.chargers}
        min={1}
        max={60}
        step={1}
        unit="个"
        onChange={(chargers) => set({ chargers })}
      />
      <Slider
        label="电池能量（统一）"
        value={spec.defaults.batteryWh}
        min={3}
        max={10}
        step={0.1}
        unit="Wh"
        onChange={(batteryWh) => setDefaults({ batteryWh })}
      />
      <Slider
        label="单次回程消耗"
        value={spec.defaults.returnWh}
        min={0.2}
        max={2}
        step={0.05}
        unit="Wh"
        onChange={(returnWh) => setDefaults({ returnWh })}
      />
      <Slider
        label="悬停功耗"
        value={spec.hoverBurn}
        min={0.04}
        max={0.2}
        step={0.005}
        unit="Wh/s"
        onChange={(hoverBurn) => set({ hoverBurn })}
      />
      <Slider
        label="安全返航余量"
        value={spec.reserveMarginWh}
        min={0.1}
        max={1.5}
        step={0.05}
        unit="Wh"
        onChange={(reserveMarginWh) => set({ reserveMarginWh })}
      />
      <Slider
        label="单程飞行时间"
        value={spec.transitSeconds}
        min={3}
        max={10}
        step={0.5}
        unit="s"
        onChange={(transitSeconds) => set({ transitSeconds })}
      />
      <Slider
        label="共处交接时长"
        value={spec.overlapSeconds}
        min={1}
        max={4}
        step={0.5}
        unit="s"
        onChange={(overlapSeconds) => set({ overlapSeconds })}
      />
      <Slider
        label="交接垂直错开"
        value={spec.handoverOffset}
        min={1.5}
        max={6}
        step={0.5}
        unit="m"
        onChange={(handoverOffset) => set({ handoverOffset })}
      />
      <Slider
        label="最小安全间距"
        value={spec.minSeparation}
        min={1}
        max={5}
        step={0.1}
        unit="m"
        onChange={(minSeparation) => set({ minSeparation })}
      />

      <div className="protected-list">
        <p className="protected-title">关键造型（窗口内禁止交接机动）</p>
        {formationIds.map((formation) => (
          <label key={formation.id} className="check">
            <input
              type="checkbox"
              checked={spec.protectedFormationIds.includes(formation.id)}
              onChange={() => toggleProtected(formation.id)}
            />
            {formation.name}
          </label>
        ))}
      </div>
    </section>
  );
}
