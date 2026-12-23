import { useId } from 'react';
import { ThemedSelect } from './FluidControls';

interface WslDistroFieldProps {
  value: string;
  distros: string[];
  unavailable: boolean;
  onChange: (name: string) => void;
}

const controlClass =
  'mt-1 w-full h-8 px-2.5 rounded-lg bg-[var(--bg-input)] border border-[var(--border-subtle)] focus:border-[var(--accent)] text-xs text-[var(--text-primary)] outline-none';

export function WslDistroField({ value, distros, unavailable, onChange }: WslDistroFieldProps) {
  const id = useId();
  const options = [
    { value: '', label: '选择发行版' },
    ...(value && !distros.includes(value) ? [{ value, label: value }] : []),
    ...distros.map((name) => ({ value: name, label: name })),
  ];
  return (
    <div className="text-[11px] text-[var(--text-secondary)]">
      <label htmlFor={id}>WSL 发行版</label>
      {distros.length > 0 ? (
        <div className="mt-1">
          <ThemedSelect
            id={id}
            value={value}
            options={options}
            onChange={onChange}
            placeholder="选择发行版"
          />
        </div>
      ) : (
        <input
          id={id}
          className={controlClass}
          placeholder="例如 Ubuntu"
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
      {unavailable && <span className="block mt-1">未检测到已安装的发行版，可手动填写名称。</span>}
    </div>
  );
}
