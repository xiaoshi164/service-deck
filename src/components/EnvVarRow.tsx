import React, { useState } from 'react';
import { Eye, EyeOff, Lock, LockOpen, Trash2 } from 'lucide-react';
import type { EnvVarItem } from '../../shared/types';
import { api } from '../lib/api';

interface EnvVarRowProps {
  item: EnvVarItem;
  keyColorClass?: string;
  showEnabledToggle?: boolean;
  keyPlaceholder?: string;
  onChange: (next: EnvVarItem) => void;
  onDelete: () => void;
}

export const EnvVarRow: React.FC<EnvVarRowProps> = ({
  item,
  keyColorClass = 'text-[#7ec787]',
  showEnabledToggle = false,
  keyPlaceholder = 'KEY',
  onChange,
  onDelete,
}) => {
  const [revealed, setRevealed] = useState(false);
  const [peekedValue, setPeekedValue] = useState<string | null>(null);
  const [loadingReveal, setLoadingReveal] = useState(false);

  const isSecret = Boolean(item.secret);
  const hasStoredSecret = isSecret && Boolean(item.hasSecret || item.secretRef) && !item.value;

  const handleToggleReveal = async () => {
    if (revealed) {
      setRevealed(false);
      return;
    }
    if (hasStoredSecret && peekedValue === null && item.secretRef) {
      setLoadingReveal(true);
      try {
        const res = await api.revealSecret(item.secretRef);
        setPeekedValue(res.value);
      } catch {
        setPeekedValue('');
      } finally {
        setLoadingReveal(false);
      }
    }
    setRevealed(true);
  };

  const handleToggleSecret = async () => {
    if (!isSecret) {
      setRevealed(false);
      setPeekedValue(null);
      onChange({ ...item, secret: true });
      return;
    }
    // Unlocking: hydrate stored plaintext first so user does not lose the value
    let nextVal = item.value;
    if (!nextVal && item.secretRef) {
      if (peekedValue !== null) {
        nextVal = peekedValue;
      } else {
        setLoadingReveal(true);
        try {
          const res = await api.revealSecret(item.secretRef);
          nextVal = res.value;
        } catch {
          nextVal = '';
        } finally {
          setLoadingReveal(false);
        }
      }
    }
    setRevealed(false);
    setPeekedValue(null);
    onChange({
      ...item,
      secret: false,
      hasSecret: false,
      value: nextVal,
    });
  };

  const displayValue = item.value
    ? item.value
    : revealed && peekedValue !== null
      ? peekedValue
      : '';

  return (
    <div className="flex items-center gap-1.5">
      {showEnabledToggle && (
        <input
          type="checkbox"
          checked={item.enabled !== false}
          onChange={(e) => onChange({ ...item, enabled: e.target.checked })}
          title="启用/停用此变量"
          className="accent-[#3574f0] cursor-pointer shrink-0"
        />
      )}
      <input
        value={item.key}
        onChange={(e) => onChange({ ...item, key: e.target.value })}
        placeholder={keyPlaceholder}
        className={`w-2/5 h-7 px-2 rounded bg-[#1e1f22] border border-[#393b40] focus:border-[#3574f0] text-xs font-mono ${keyColorClass} outline-none`}
      />
      <span className="text-[#6f737a]">=</span>
      <div className="relative flex-1 flex items-center min-w-0">
        <input
          type={isSecret && !revealed ? 'password' : 'text'}
          value={displayValue}
          onChange={(e) => {
            setPeekedValue(null);
            onChange({ ...item, value: e.target.value });
          }}
          placeholder={
            hasStoredSecret
              ? '已加密存入系统凭据（留空保持不变，输入即覆盖）'
              : isSecret
                ? '输入敏感密钥（保存后将存入 Windows 凭据管理器）'
                : 'VALUE'
          }
          className={`w-full h-7 pl-2 ${
            isSecret ? 'pr-7' : 'pr-2'
          } rounded bg-[#1e1f22] border ${
            isSecret ? 'border-[#f0c674]/45 focus:border-[#f0c674]' : 'border-[#393b40] focus:border-[#3574f0]'
          } text-xs font-mono text-white outline-none`}
        />
        {isSecret && (
          <button
            type="button"
            disabled={loadingReveal}
            onClick={() => void handleToggleReveal()}
            title={revealed ? '隐藏明文' : '查看明文'}
            className="absolute right-1.5 p-0.5 text-[#8a8e98] hover:text-white cursor-pointer"
          >
            {revealed ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
          </button>
        )}
      </div>
      <button
        type="button"
        disabled={loadingReveal}
        onClick={() => void handleToggleSecret()}
        title={
          isSecret
            ? '已开启密钥保护（存于系统凭据管理器，点击取消）'
            : '设为密钥（打码隐藏并存入 Windows 凭据管理器）'
        }
        className={`p-1 rounded border cursor-pointer shrink-0 transition-colors ${
          isSecret
            ? 'bg-[#f0c674]/15 border-[#f0c674]/40 text-[#f0c674]'
            : 'border-transparent text-[#8a8e98] hover:text-white hover:bg-white/[0.06]'
        }`}
      >
        {isSecret ? <Lock className="w-3.5 h-3.5" /> : <LockOpen className="w-3.5 h-3.5" />}
      </button>
      <button
        type="button"
        onClick={onDelete}
        title="删除变量"
        className="p-1 text-[#8a8e98] hover:text-[#f75464] cursor-pointer shrink-0"
      >
        <Trash2 className="w-3.5 h-3.5" />
      </button>
    </div>
  );
};
