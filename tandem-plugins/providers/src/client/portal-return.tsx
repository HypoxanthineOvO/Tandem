import React, { useEffect, useState } from 'react';
import { portalForOrigin, type PortalConfig } from '../portal-config.js';
interface PortalRpc { call(channel: string, method: string, payload: unknown): Promise<{ ok: boolean; value?: unknown }> }
/** Optional profile-owned navigation, hidden until a validated public projection is available. */
export function PortalReturnLink({ wide, rpc, origin, fallbackLabel }: { wide: boolean; rpc: PortalRpc; origin: string; fallbackLabel: string }) {
  const [portal, setPortal] = useState<PortalConfig>();
  useEffect(() => {
    let active = true;
    setPortal(undefined);
    void rpc.call('/api', 'vsp-providers.clientConfig', {}).then(result => {
      if (!active) return;
      const ui = result.ok ? (result.value as { ui?: unknown } | undefined)?.ui : undefined;
      setPortal(portalForOrigin(ui, origin));
    }, () => { if (active) setPortal(undefined); });
    return () => { active = false; };
  }, [rpc, origin]);
  if (!portal) return null;
  const label = portal.label ?? fallbackLabel;
  return <a className="vsp-return" href={portal.returnUrl} aria-label={label}>{wide ? `← ${label}` : '←'}</a>;
}
