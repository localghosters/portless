import { parseHostHeader, isValidServiceName } from './validate.js';
/**
 * Maps a Host header to a routing decision.
 *
 * Only `<name>.<domain>` (and bare `<domain>`) are served. Any other Host is
 * refused, which is what stops DNS-rebinding: a page on evil.example whose
 * DNS answer points at 127.0.0.1 still sends `Host: evil.example`.
 */
export function routeHost(hostHeader, table, domain = 'localhost') {
    const parsed = parseHostHeader(hostHeader);
    if (!parsed)
        return { kind: 'bad-host' };
    const { hostname, port: hostPort } = parsed;
    if (hostname === domain)
        return { kind: 'index', hostPort };
    const suffix = '.' + domain;
    if (!hostname.endsWith(suffix))
        return { kind: 'forbidden-host', host: hostname };
    const label = hostname.slice(0, -suffix.length);
    if (!isValidServiceName(label))
        return { kind: 'unknown-service', name: label, hostPort };
    const target = table.lookup(label);
    if (!target)
        return { kind: 'unknown-service', name: label, hostPort };
    return { kind: 'service', name: label, target, hostPort };
}
//# sourceMappingURL=router.js.map