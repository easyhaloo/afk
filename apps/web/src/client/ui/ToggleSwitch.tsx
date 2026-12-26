import './ui.css';

export interface ToggleSwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  label?: string;
  ariaLabel?: string;
}

export function ToggleSwitch({ checked, onChange, disabled, label, ariaLabel }: ToggleSwitchProps) {
  return (
    <label className="afk-switch" onClick={event => event.stopPropagation()}>
      <input
        type="checkbox"
        role="switch"
        className="afk-switch-input"
        checked={checked}
        disabled={disabled}
        aria-label={ariaLabel}
        onChange={event => onChange(event.target.checked)}
      />
      <span className="afk-switch-track" aria-hidden="true"><span className="afk-switch-thumb" /></span>
      {label && <span className="afk-switch-label">{label}</span>}
    </label>
  );
}
