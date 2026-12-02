import React from 'react'

/**
 * Reusable settings row with a title, description, optional note, switch button, and collapsible body.
 */
export function SwitchRow({
  title,
  desc,
  note,
  checked,
  ariaLabel,
  disabled = false,
  onToggle,
  children,
}) {
  return (
    <div className="eg-setting-row">
      <div className="eg-setting-head">
        <div className="eg-setting-info">
          <div className="eg-setting-title">{title}</div>
          {desc ? <div className="eg-setting-desc">{desc}</div> : null}
          {note ? <div className="eg-setting-note">{note}</div> : null}
        </div>
        <button
          type="button"
          className="eg-switch"
          role="switch"
          aria-checked={checked ? 'true' : 'false'}
          aria-label={ariaLabel || title}
          disabled={disabled}
          onClick={onToggle}
        />
      </div>
      {children}
    </div>
  )
}
