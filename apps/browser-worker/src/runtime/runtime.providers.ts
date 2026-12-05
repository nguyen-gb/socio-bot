import { ConfigService } from '@nestjs/config';
import { AdsPowerProvider, BrowserRuntime, MoreLoginProvider } from '@socio/browser-runtime';
import { parseProfileEncryptionKey } from '@socio/object-storage';
import type { WorkerEnvironment } from '../config/environment';

export const BROWSER_RUNTIME = Symbol('BROWSER_RUNTIME');

export const browserRuntimeProvider = {
  provide: BROWSER_RUNTIME,
  inject: [ConfigService],
  // Session-cookie state uses the same key as encrypted profile snapshots.
  useFactory: (config: ConfigService<WorkerEnvironment, true>) =>
    new BrowserRuntime(
      config.get('profileRoot', { infer: true }),
      config.get('browserSlots', { infer: true }),
      parseProfileEncryptionKey(config.get('profileEncryptionKey', { infer: true })),
      undefined,
      {
        externalProviders: {
          morelogin: new MoreLoginProvider({
            baseUrl: config.get('moreLoginApiUrl', { infer: true }),
            apiToken: config.get('moreLoginApiToken', { infer: true }),
            osType: config.get('moreLoginOsType', { infer: true }),
          }),
          adspower: new AdsPowerProvider({
            baseUrl: config.get('adsPowerApiUrl', { infer: true }),
            apiKey: config.get('adsPowerApiKey', { infer: true }),
            groupId: config.get('adsPowerGroupId', { infer: true }),
          }),
        },
      },
    ),
};
