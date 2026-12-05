import type {
  AdsPowerProviderConfig,
  AntidetectBrowserProvider,
  ExternalBrowserProviderName,
  MoreLoginProviderConfig,
} from './antidetect-provider';
import { AdsPowerProvider } from './adspower-provider';
import { MoreLoginProvider } from './morelogin-provider';

export * from './antidetect-provider';
export * from './morelogin-provider';
export * from './adspower-provider';

export function createAntidetectProvider(
  engine: ExternalBrowserProviderName,
  config?: MoreLoginProviderConfig | AdsPowerProviderConfig,
): AntidetectBrowserProvider {
  if (engine === 'morelogin') {
    return new MoreLoginProvider(config as MoreLoginProviderConfig | undefined);
  }
  return new AdsPowerProvider(config as AdsPowerProviderConfig | undefined);
}
