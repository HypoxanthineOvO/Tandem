/**
 * Plugin stylesheet. All colors, radii and fonts come from host `--dsw-*`
 * tokens so the panel follows the light/dark theme; the four permission tones
 * are plugin-level variables mapped onto state tokens because the host alias
 * set has no dedicated permission colors.
 */

/** Attribute marking the stylesheet's owner for idempotent install/removal. */
export const STYLE_ATTRIBUTE = 'data-secret-vault-style'

/** Plugin-level permission variables and layout rules. */
export const STYLES = String.raw`
[data-secret-vault]{
  --sv-visible: var(--dsw-alias-label-secondary);
  --sv-visible-bg: var(--dsw-alias-bg-layer-2);
  --sv-visible-bd: var(--dsw-alias-border-l2);
  --sv-self: var(--dsw-alias-link);
  --sv-self-bg: color-mix(in srgb, var(--dsw-alias-link) 10%, var(--dsw-alias-bg-base));
  --sv-self-bd: color-mix(in srgb, var(--dsw-alias-link) 36%, transparent);
  --sv-ask: var(--dsw-alias-state-warn-primary);
  --sv-ask-bg: var(--dsw-alias-state-warn-tertiary);
  --sv-ask-bd: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 40%, transparent);
  --sv-human: var(--dsw-alias-state-error-primary);
  --sv-human-bg: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, var(--dsw-alias-bg-base));
  --sv-human-bd: color-mix(in srgb, var(--dsw-alias-state-error-primary) 38%, transparent);
  --sv-ok: var(--dsw-alias-state-success-primary);
  --sv-ok-bg: color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, var(--dsw-alias-bg-base));
  --sv-radius: var(--dsw-radius-md);
  --sv-radius-lg: var(--dsw-radius-lg);
  --sv-mono: var(--ds-font-family-code);
  color: var(--dsw-alias-label-primary);
  font: var(--dsw-font-xs-13)/1.5 var(--dsw-font-family);
  display: flex; flex-direction: column; height: 100%; min-height: 0; box-sizing: border-box;
}
[data-secret-vault] *{box-sizing:border-box}
[data-secret-vault] .sv-body{flex:1;overflow:auto;padding:10px 12px 20px}
[data-secret-vault] .sv-head{display:flex;align-items:center;gap:8px;padding:8px 12px;border-bottom:1px solid var(--dsw-alias-border-l2)}
[data-secret-vault] .sv-head-title{font-weight:600;font-size:13px}
[data-secret-vault] .sv-grow{flex:1}
[data-secret-vault] .sv-muted{color:var(--dsw-alias-label-tertiary)}
[data-secret-vault] .sv-hint{font-size:11.5px;color:var(--dsw-alias-label-tertiary);line-height:1.5}
[data-secret-vault] .sv-mono{font-family:var(--sv-mono);font-size: var(--dsh-type-meta-size);word-break:break-all}
[data-secret-vault] .sv-demo{font-size: var(--dsh-type-micro-size);color:var(--dsw-alias-state-warn-primary);background:var(--sv-ask-bg);border:1px solid var(--sv-ask-bd);border-radius:999px;padding:1px 8px;white-space:nowrap}
[data-secret-vault] .sv-chip{display:inline-flex;align-items:center;gap:4px;height:22px;padding:0 8px;border-radius:999px;font-size: var(--dsh-type-micro-size);border:1px solid}
[data-secret-vault] .sv-chip.open{color:var(--dsw-alias-state-success-primary);background:var(--sv-ok-bg);border-color:color-mix(in srgb, var(--sv-ok) 40%, transparent)}
[data-secret-vault] .sv-chip.closed{color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);border-color:var(--dsw-alias-border-l3)}
[data-secret-vault] .sv-iconbtn{border:0;background:none;width:26px;height:26px;border-radius:var(--sv-radius);color:var(--dsw-alias-label-secondary);display:inline-flex;align-items:center;justify-content:center;cursor:pointer}
[data-secret-vault] .sv-iconbtn:hover{background:var(--dsw-alias-interactive-bg-hover)}
[data-secret-vault] .sv-btn{height:28px;padding:0 12px;border-radius:var(--sv-radius);border:1px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size: var(--dsh-type-meta-size);display:inline-flex;align-items:center;gap:6px;cursor:pointer;white-space:nowrap}
[data-secret-vault] .sv-btn:hover{background:var(--dsw-alias-interactive-bg-hover)}
[data-secret-vault] .sv-btn[disabled]{opacity:.55;cursor:default}
[data-secret-vault] .sv-btn.primary{background:var(--dsw-alias-button-primary-fill);border-color:transparent;color:var(--dsw-alias-label-primary-foreground)}
[data-secret-vault] .sv-btn.ghost{border-color:transparent;background:none;color:var(--dsw-alias-label-secondary)}
[data-secret-vault] .sv-btn.danger{color:var(--sv-human);border-color:var(--sv-human-bd)}
[data-secret-vault] .sv-btn.sm{height:24px;padding:0 8px;font-size: var(--dsh-type-micro-size);border-radius:calc(var(--sv-radius) - 2px)}
[data-secret-vault] .sv-sec{margin-top:14px}
[data-secret-vault] .sv-sech{display:flex;align-items:center;gap:6px;font-size: var(--dsh-type-micro-size);font-weight:600;color:var(--dsw-alias-label-tertiary);padding:0 2px 6px}
[data-secret-vault] .sv-sech .sv-count{font-weight:400;color:var(--dsw-alias-label-caption)}
[data-secret-vault] .sv-card{border:1px solid var(--dsw-alias-border-l2);border-radius:var(--sv-radius-lg);background:var(--dsw-alias-bg-base);overflow:hidden}
[data-secret-vault] .sv-row{display:flex;align-items:center;gap:8px;padding:8px 10px;border-top:1px solid var(--dsw-alias-border-l1)}
[data-secret-vault] .sv-row:first-child{border-top:0}
[data-secret-vault] .sv-row.top{align-items:flex-start}
[data-secret-vault] .sv-row .sv-main{flex:1;min-width:0}
[data-secret-vault] .sv-name{font-size:12.5px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
[data-secret-vault] .sv-meta{font-size: var(--dsh-type-micro-size);color:var(--dsw-alias-label-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
[data-secret-vault] .sv-expand{border:0;background:none;padding:0;display:flex;align-items:center;gap:4px;color:inherit;font:inherit;cursor:pointer;text-align:left;min-width:0}
[data-secret-vault] .sv-kicon{width:26px;height:26px;border-radius:6px;background:var(--dsw-alias-bg-layer-2);display:flex;align-items:center;justify-content:center;color:var(--dsw-alias-label-secondary);flex:none}
[data-secret-vault] .sv-banner{display:flex;gap:8px;padding:9px 10px;border-radius:var(--sv-radius);background:var(--sv-ask-bg);border:1px solid var(--sv-ask-bd);font-size: var(--dsh-type-meta-size);color:var(--dsw-alias-label-primary)}
[data-secret-vault] .sv-banner.soft{background:var(--dsw-alias-bg-layer-2);border-color:var(--dsw-alias-border-l1);color:var(--dsw-alias-label-tertiary)}
[data-secret-vault] .sv-banner b{font-weight:600}
[data-secret-vault] .sv-banner .sv-acts{display:flex;gap:6px;margin-top:6px;flex-wrap:wrap}
[data-secret-vault] .sv-search{display:flex;align-items:center;gap:6px;height:28px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--sv-radius);padding:0 8px;color:var(--dsw-alias-label-caption);font-size: var(--dsh-type-meta-size);margin-bottom:8px}
[data-secret-vault] .sv-search input{border:0;background:none;outline:none;color:var(--dsw-alias-label-primary);font:inherit;flex:1;min-width:0}
[data-secret-vault] .sv-chips{display:flex;gap:4px;flex-wrap:wrap;margin-bottom:8px}
[data-secret-vault] .sv-chipbtn{height:22px;padding:0 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;font-size: var(--dsh-type-micro-size);color:var(--dsw-alias-label-secondary);display:inline-flex;align-items:center;gap:4px;background:none;cursor:pointer}
[data-secret-vault] .sv-chipbtn.on{background:var(--sv-self-bg);border-color:var(--sv-self);color:var(--dsw-alias-label-primary)}
[data-secret-vault] .sv-cat{font-size: var(--dsh-type-micro-size);color:var(--dsw-alias-label-tertiary);padding:8px 10px 2px;display:flex;align-items:center;gap:6px}
[data-secret-vault] .sv-field{display:flex;flex-direction:column;gap:4px;font-size: var(--dsh-type-meta-size);color:var(--dsw-alias-label-secondary);min-width:0}
[data-secret-vault] .sv-input{height:30px;border:1px solid var(--dsw-alias-border-l3);border-radius:var(--sv-radius);padding:0 9px;font:inherit;font-size:12.5px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);min-width:0}
[data-secret-vault] .sv-input:focus{outline:none;border-color:var(--dsw-alias-state-business-primary);box-shadow:0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-business-primary) 16%, transparent)}
[data-secret-vault] textarea.sv-input{height:auto;min-height:64px;padding:7px 9px;resize:vertical;font-family:var(--sv-mono);font-size:11.5px}
[data-secret-vault] .sv-seg{display:inline-flex;background:var(--dsw-alias-bg-layer-2);border-radius:var(--sv-radius);padding:2px;gap:2px}
[data-secret-vault] .sv-seg button{border:0;background:none;color:var(--dsw-alias-label-secondary);font:inherit;font-size: var(--dsh-type-meta-size);padding:4px 12px;border-radius:calc(var(--sv-radius) - 2px);cursor:pointer;white-space:nowrap}
[data-secret-vault] .sv-seg button.on{background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);box-shadow:0 1px 2px rgba(0,0,0,.1)}
[data-secret-vault] .sv-grid2{display:grid;grid-template-columns:1fr 1fr;gap:10px}
[data-secret-vault] .sv-mask{position:fixed;inset:0;background:rgba(0,0,0,.28);display:flex;align-items:center;justify-content:center;z-index:1000;padding:16px}
[data-secret-vault] .sv-dlg{width:560px;max-width:100%;max-height:calc(100vh - 48px);background:var(--dsw-alias-bg-base);border-radius:var(--dsw-radius-lg);box-shadow:0 20px 50px rgba(0,0,0,.18);display:flex;flex-direction:column;overflow:hidden}
[data-secret-vault] .sv-dlg.narrow{width:460px}
[data-secret-vault] .sv-dlg.wide{width:620px}
[data-secret-vault] .sv-dh{display:flex;align-items:center;gap:8px;padding:13px 16px;font-weight:600;font-size: var(--dsh-type-body-size);border-bottom:1px solid var(--dsw-alias-border-l1)}
[data-secret-vault] .sv-db{padding:12px 16px 16px;display:flex;flex-direction:column;gap:12px;overflow:auto}
[data-secret-vault] .sv-df{display:flex;align-items:center;gap:8px;padding:11px 16px;border-top:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1)}
[data-secret-vault] .sv-safe{display:flex;gap:8px;align-items:flex-start;padding:8px 10px;border-radius:var(--sv-radius);background:var(--sv-ok-bg);color:var(--dsw-alias-label-secondary);font-size: var(--dsh-type-meta-size);line-height:1.5}
[data-secret-vault] .sv-safe svg{color:var(--sv-ok);flex:none;margin-top:1px}
[data-secret-vault] .sv-ftable{border:1px solid var(--dsw-alias-border-l2);border-radius:var(--sv-radius);overflow:hidden}
[data-secret-vault] .sv-frow{display:grid;grid-template-columns:112px 1fr 118px 56px;gap:8px;align-items:center;padding:6px 9px;border-top:1px solid var(--dsw-alias-border-l1);font-size:12.5px}
[data-secret-vault] .sv-frow:first-child{border-top:0}
[data-secret-vault] .sv-frow.h{background:var(--dsw-alias-bg-layer-1);font-size: var(--dsh-type-micro-size);color:var(--dsw-alias-label-tertiary);padding:4px 9px}
[data-secret-vault] .sv-frow .sv-val{display:flex;align-items:center;gap:6px;min-width:0}
[data-secret-vault] .sv-frow .sv-val input{flex:1;min-width:0}
[data-secret-vault] .sv-secret{font-family:var(--sv-mono);font-size: var(--dsh-type-meta-size);display:flex;flex-wrap:wrap;align-items:center;gap:6px;min-width:0}
[data-secret-vault] .sv-reveal{background:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, var(--dsw-alias-bg-base));border-radius:4px;padding:1px 4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
[data-secret-vault] .sv-secret-summary{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;flex-basis:100%;font-family:var(--dsw-font-family)}
[data-secret-vault] .sv-secret-shape{padding:2px 6px;border-radius:var(--sv-radius);background:var(--sv-visible-bg);color:var(--sv-visible);white-space:pre-wrap;unicode-bidi:isolate}
[data-secret-vault] .sv-secret-warning{color:var(--sv-ask)}
[data-secret-vault] .sv-secret>.sv-input{flex:1 1 8em}
[data-secret-vault] .sv-typed-fields,[data-secret-vault] .sv-typed-key{display:grid;gap:8px;min-width:0}
[data-secret-vault] .sv-typed-key{margin:0;border:1px solid var(--sv-visible-bd);border-radius:var(--sv-radius);padding:8px}
[data-secret-vault].sv-inline{display:inline-flex;flex-direction:row;align-items:center;height:auto}
[data-secret-vault] .sv-composer-trigger{display:inline-flex;align-items:center;gap:4px;background:transparent;border:0;border-radius:var(--sv-radius);padding:4px 6px;min-height:28px;font:inherit;color:var(--sv-visible);cursor:pointer;white-space:nowrap}
@media (hover:hover){[data-secret-vault] .sv-composer-trigger:hover:not(:disabled){background:var(--sv-visible-bg)}}
[data-secret-vault] .sv-composer-trigger:disabled{opacity:.55;cursor:default}
.sv-composer-popover{max-width:calc(100vw - 24px);max-height:calc(100dvh - 24px);overflow:auto}
[data-secret-vault].sv-secret-input-form,[data-secret-vault].sv-prompt-card{height:auto;gap:8px;padding:12px}
[data-secret-vault] .sv-check-row,[data-secret-vault] .sv-prompt-heading{display:flex;align-items:center;gap:6px}
[data-secret-vault] .sv-actions:has(> button[type="submit"]){justify-content:flex-end}
[data-secret-vault] .sv-token-fallback,[data-secret-vault] .sv-prompt-heading,[data-secret-vault] .sv-hint{overflow-wrap:anywhere}
[data-secret-vault].sv-prompt-card{border:1px solid var(--sv-visible-bd);border-radius:var(--sv-radius-lg);background:var(--dsw-alias-bg-base);max-height:40dvh;overflow:auto}
[data-secret-vault] .sv-prompt-heading strong{font-weight:500}
[data-secret-vault] .sv-prompt-heading svg{flex:none}
[data-secret-vault] .sv-prompt-meta{display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(min(100%,10em),1fr))}
[data-secret-vault] .sv-prompt-details>summary{cursor:pointer;color:var(--sv-visible)}
[data-secret-vault] .sv-prompt-details>.sv-field{margin-top:6px}
[data-secret-vault].sv-secret-pill{gap:4px;max-width:100%;padding:0 6px;border:1px solid var(--sv-visible-bd);border-radius:var(--sv-radius);background:var(--sv-visible-bg);color:var(--sv-visible);overflow-wrap:anywhere;vertical-align:baseline}
[data-secret-vault].sv-secret-pill svg{flex:none}
[data-secret-vault] .sv-countdown{font-size:10.5px;color:var(--sv-ask);white-space:nowrap}
[data-secret-vault] .sv-select{height:28px;border:1px solid var(--dsw-alias-border-l3);border-radius:var(--sv-radius);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:11.5px;padding:0 6px;display:inline-flex;align-items:center;gap:4px}
[data-secret-vault] .sv-notice{font-size:11.5px;color:var(--dsw-alias-label-tertiary)}
[data-secret-vault] .sv-error{color:var(--sv-human);font-size:11.5px}
[data-secret-vault] .sv-split{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
[data-secret-vault] .sv-vc{border:1px solid var(--dsw-alias-border-l2);border-radius:var(--sv-radius-lg);background:var(--dsw-alias-bg-base);overflow:hidden;max-width:620px}
[data-secret-vault] .sv-vc.wide{min-width:520px}
[data-secret-vault] .sv-vch{display:flex;align-items:center;gap:8px;padding:9px 14px;border-bottom:1px solid var(--dsw-alias-border-l1);font-weight:600;font-size:13px}
[data-secret-vault] .sv-vch .sv-who{font-weight:400;color:var(--dsw-alias-label-tertiary);font-size: var(--dsh-type-meta-size);margin-left:auto}
[data-secret-vault] .sv-vcb{padding:10px 14px;display:grid;grid-template-columns:72px 1fr;gap:6px 10px;font-size:12.5px;align-items:center}
[data-secret-vault] .sv-vcb .k{color:var(--dsw-alias-label-tertiary);font-size:12px}
[data-secret-vault] .sv-vcf{display:flex;align-items:center;gap:8px;padding:9px 14px;background:var(--dsw-alias-bg-layer-1);border-top:1px solid var(--dsw-alias-border-l1);flex-wrap:wrap}
[data-secret-vault] .sv-vc.ask{border-color:var(--sv-ask-bd)}
[data-secret-vault] .sv-vc.ask .sv-vch{background:var(--sv-ask-bg);color:var(--dsw-alias-label-primary)}
[data-secret-vault] .sv-vc.done .sv-vch{background:var(--sv-ok-bg)}
[data-secret-vault] .sv-vc.deny .sv-vch{background:var(--dsw-alias-bg-layer-2)}
[data-secret-vault] .sv-vc.locked{border-color:var(--sv-ask-bd)}
[data-secret-vault] .sv-cmd{font:12px/1.5 var(--sv-mono);background:var(--dsw-alias-bg-layer-2);border-radius:6px;padding:6px 8px;white-space:pre-wrap;word-break:break-all;color:var(--dsw-alias-label-primary)}
[data-secret-vault] .sv-radio{display:inline-flex;align-items:center;gap:6px;font-size: var(--dsh-type-meta-size);color:var(--dsw-alias-label-primary);cursor:pointer;padding:3px 6px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--sv-radius)}
[data-secret-vault] .sv-radio.on{border-color:var(--sv-self);background:var(--sv-self-bg)}
[data-secret-vault] .sv-radio input{margin:0;accent-color:var(--dsw-alias-brand-primary)}
[data-secret-vault] .sv-receipt{display:flex;align-items:center;gap:8px;font-size: var(--dsh-type-meta-size);color:var(--dsw-alias-label-secondary);border:1px dashed var(--dsw-alias-border-l3);border-radius:var(--sv-radius);padding:7px 10px;max-width:620px;flex-wrap:wrap}
[data-secret-vault] .sv-receipt .sv-ok{color:var(--dsw-alias-state-success-primary)}
[data-secret-vault] .sv-check{display:inline-flex;align-items:center;gap:6px;font-size: var(--dsh-type-meta-size);color:var(--dsw-alias-label-primary)}
[data-secret-vault] .sv-composerchip{border:1px solid var(--dsw-alias-border-l2);border-radius:999px;padding:1px 8px;font-size: var(--dsh-type-micro-size);color:var(--dsw-alias-label-secondary);background:none;display:inline-flex;align-items:center;gap:4px;cursor:pointer}
[data-secret-vault] .sv-composerchip.locked{color:var(--sv-ask);border-color:var(--sv-ask-bd)}
[data-secret-vault] .sv-timerow{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:4px}

/* Settings › Vault page (spec 04-modules §9); tokens only. */
.sv-settings { display: flex; flex-direction: column; gap: var(--dsh-space-4); color: var(--dsw-alias-label-primary); }
.sv-settings-skeleton { display: flex; flex-direction: column; gap: var(--dsh-space-2); }
.sv-settings-body { display: flex; flex-direction: column; gap: var(--dsh-space-3); }
.sv-settings-toolbar { display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: space-between; gap: var(--dsh-space-3); }
.sv-settings-actions { display: flex; align-items: center; gap: var(--dsh-space-2); }
.sv-settings-table { display: flex; flex-direction: column; }
.sv-settings-head, .sv-settings-row { display: grid; grid-template-columns: minmax(120px, 1.4fr) minmax(100px, 1.4fr) minmax(80px, 1fr) minmax(88px, 0.9fr) auto; align-items: center; gap: var(--dsh-space-3); min-height: var(--dsh-row-h-single); padding: 0 var(--dsh-space-2); }
.sv-settings-head { font: var(--dsh-type-meta); color: var(--dsw-alias-label-secondary); border-bottom: 0.5px solid var(--dsw-alias-border-l2); }
.sv-settings-row { font-size: var(--dsh-type-control-size); line-height: var(--dsh-type-control-line); border-bottom: 0.5px solid var(--dsw-alias-border-l1); }
.sv-settings-row:hover { background: var(--dsw-alias-interactive-bg-hover); }
.sv-settings-namecell { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.sv-alias { font-size: 11px; color: var(--dsw-alias-label-tertiary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sv-settings-name { min-width: 0; padding: 0; border: none; background: transparent; cursor: pointer; font: inherit; color: var(--dsw-alias-label-primary); text-align: left; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sv-settings-cell { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-secondary); }
.sv-settings-meta { font-size: var(--dsh-type-meta-size); }
.sv-settings-tag { display: inline-flex; padding: 0 var(--dsh-space-1-5); border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-interactive-bg-hover); font: var(--dsh-type-micro); color: var(--dsw-alias-label-secondary); }
.sv-settings-tag-warn { background: var(--dsw-alias-state-warn-tertiary); color: var(--dsw-alias-state-warn-label); }
.sv-settings-private { display: flex; flex-direction: column; align-items: flex-start; gap: var(--dsh-space-0-5); }
.sv-settings-row-actions { display: flex; justify-content: flex-end; }
.sv-settings-state { display: flex; flex-direction: column; align-items: flex-start; gap: var(--dsh-space-2); padding: var(--dsh-space-4); border-radius: var(--dsw-radius-xl); background: var(--dsw-alias-bg-layer-2); box-shadow: var(--dsw-elevation-panel); font-size: var(--dsh-type-body-size); line-height: var(--dsh-type-body-line); }
.sv-settings-state p { margin: 0; }
.sv-settings-hint { color: var(--dsw-alias-label-secondary); font-size: var(--dsh-type-meta-size); }
.sv-settings-error { margin: 0; font-size: var(--dsh-type-meta-size); color: var(--dsw-alias-state-error-primary); }
.sv-settings-notice { margin: 0; font-size: var(--dsh-type-meta-size); color: var(--dsh-accent); }
.sv-settings-advanced-body { display: flex; flex-direction: column; gap: var(--dsh-space-2); padding: var(--dsh-space-2) 0; }
.sv-settings-adv-row { display: flex; align-items: center; justify-content: space-between; gap: var(--dsh-space-3); font-size: var(--dsh-type-control-size); }
@media (max-width: 767px) {
  .sv-settings-head { display: none; }
  .sv-settings-row { grid-template-columns: 1fr auto; padding: var(--dsh-space-2); row-gap: var(--dsh-space-1); }
  .sv-settings-actions { width: 100%; }
  .sv-settings-actions > :first-child { flex: 1; }
}
`

let installed = false

/**
 * Install the stylesheet once into the document head.
 * @returns a disposer removing the stylesheet element.
 */
export function installStyles(): () => void {
  if (installed) return () => { /* a previous owner keeps the shared sheet */ }
  const element = document.createElement('style')
  element.setAttribute(STYLE_ATTRIBUTE, '')
  element.textContent = STYLES
  document.head.append(element)
  installed = true
  return () => {
    element.remove()
    installed = false
  }
}
