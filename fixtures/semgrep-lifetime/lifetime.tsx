// Annotated fixture for manifests/semgrep-lifetime/resource-lifetime.yaml. Read by a scanner, never compiled or run.
import { useEffect, useRef } from 'react';

// ruleid: cw-subscription-never-removed-ts
export function A(h: any) { useEffect(() => { window.addEventListener("resize", h); }, []); }
// ok: cw-subscription-never-removed-ts
export function B(h: any) { useEffect(() => { window.addEventListener("resize", h); return () => { window.removeEventListener("resize", h); }; }, []); }
// ruleid: cw-subscription-never-removed-ts
export function C(f: any) { useEffect(() => { setInterval(f, 1000); }, []); }
// ok: cw-subscription-never-removed-ts
export function D(f: any) { useEffect(() => { const t = setInterval(f, 1000); return () => clearInterval(t); }, []); }

// ok: cw-subscription-never-removed-ts
export function R(f: any) { const r = useRef(null); useEffect(() => { r.current = setInterval(f, 1000); }, []); useEffect(() => () => clearInterval(r.current), []); }
