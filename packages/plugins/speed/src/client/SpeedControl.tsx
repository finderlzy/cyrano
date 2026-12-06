// 语速控件：滑块加当前倍数，一键回到原速。取值范围来自后端的参数声明。
import type { InferenceParamControlProps } from '@cyrano/client-util'

export function SpeedControl({ param, value, onChange }: InferenceParamControlProps) {
  return (
    <div className="field" data-testid="speed-control">
      <span>
        {param.title}：<span data-testid="param-speed-value">{value.toFixed(2)} 倍</span>
      </span>
      <div className="row-wrap">
        <input
          type="range"
          data-testid="param-speed"
          min={param.min}
          max={param.max}
          step={param.step}
          value={value}
          onChange={(event) => onChange(Number(event.target.value))}
        />
        <button
          type="button"
          className="button button-quiet"
          data-testid="param-speed-reset"
          disabled={value === param.default}
          onClick={() => onChange(param.default)}
        >
          原速
        </button>
      </div>
      <span className="muted small">{param.description}</span>
    </div>
  )
}
