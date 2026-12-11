import { useId } from 'react';

interface WslDistroFieldProps {
  value: string;
  distros: string[];
  unavailable: boolean;
  onChange: (name: string) => void;
}

const controlClass =
  'mt-1 w-full h-8 px-2.5 rounded-lg bg-[#141518] border border-white/[0.09] focus:border-[#3574f0] text-xs text-white outline-none';

export function WslDistroField({ value, distros, unavailable, onChange }: WslDistroFieldProps) {
  const id = useId();
  return (
    <div className="text-[11px] text-[#9aa0ae]">
      <label htmlFor={id}>WSL 发行版</label>
      {distros.length > 0 ? (
        <select id={id} className={controlClass} value={value} onChange={(e) => onChange(e.target.value)}>
          <option value="">选择发行版</option>
          {value && !distros.includes(value) && <option value={value}>{value}</option>}
          {distros.map((name) => <option key={name} value={name}>{name}</option>)}
        </select>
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
