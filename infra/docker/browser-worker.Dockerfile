FROM mcr.microsoft.com/playwright:v1.63.0-noble
WORKDIR /app
RUN corepack enable
ARG BROWSER_ENGINE=chrome
ARG FINGERPRINT_CHROMIUM_VERSION=150.0.7871.186
RUN apt-get update && apt-get install -y --no-install-recommends xvfb && rm -rf /var/lib/apt/lists/*
# Use the branded Google Chrome binary for production browser sessions.
# The Playwright base image provides Chromium, but not necessarily Chrome.
RUN npx playwright install chrome
RUN if [ "$BROWSER_ENGINE" = "fingerprint-chromium" ]; then \
      apt-get update && apt-get install -y --no-install-recommends curl xz-utils && \
      rm -rf /var/lib/apt/lists/* && \
      mkdir -p /opt/fingerprint-chromium && \
      curl -fsSL "https://github.com/adryfish/fingerprint-chromium/releases/download/${FINGERPRINT_CHROMIUM_VERSION}/ungoogled-chromium-${FINGERPRINT_CHROMIUM_VERSION}-1-x86_64_linux.tar.xz" -o /tmp/fp-chromium.tar.xz && \
      tar -xJf /tmp/fp-chromium.tar.xz --strip-components=1 -C /opt/fingerprint-chromium && \
      rm -f /tmp/fp-chromium.tar.xz; \
    fi
COPY . .
RUN chmod +x /app/infra/docker/browser-worker-entrypoint.sh
RUN corepack pnpm install --frozen-lockfile
# Proxy checks use Playwright's headless shell, independently of profile Chrome.
# Use the installed project CLI to select the matching binary revision, and
# preserve other browser installations that may be used by the profile runtime.
RUN node apps/browser-worker/node_modules/playwright/cli.js install --no-remove chromium-headless-shell
RUN corepack pnpm --filter @socio/browser-worker... build
RUN mkdir -p /var/lib/socio/profiles /var/lib/socio/artifacts /var/lib/socio/object-storage /var/log/socio /run/secrets/socio && chown -R pwuser:pwuser /app /var/lib/socio /var/log/socio /run/secrets/socio
ENV NODE_ENV=production
ENV BROWSER_ENGINE=${BROWSER_ENGINE}
USER pwuser
EXPOSE 3010
ENTRYPOINT ["/app/infra/docker/browser-worker-entrypoint.sh"]
