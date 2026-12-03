export type ProxyIpType = 'RESIDENTIAL' | 'DATACENTER' | 'MOBILE' | 'UNKNOWN';

export interface ProxyCheckWorkflowInput {
  organizationId: string;
  proxyId: string;
}

export interface ProxyCheckResult {
  ok: boolean;
  check: 'playwright_navigation';
  latencyMs?: number;
  locale?: string;
  languages?: string[];
  timezoneId?: string;
  exitIp?: string;
  countryCode?: string;
  city?: string;
  latitude?: number;
  longitude?: number;
  isp?: string;
  asn?: string;
  ipType?: ProxyIpType;
  dnsCountryCode?: string;
  dnsLeak?: boolean;
  warnings?: string[];
  error?: string;
}
