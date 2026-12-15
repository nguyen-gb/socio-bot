'use client';

import { Flex, Image, Space, Tag, Typography } from 'antd';
import type { FailureScreenshotMeta } from '../lib/facebook-campaign-detail';

export function FailureScreenshotPreview({
  screenshot,
  resolveTargetLabel,
}: {
  screenshot: FailureScreenshotMeta;
  resolveTargetLabel?: (target: string) => string;
}) {
  const src = `/api/tasks/artifacts/${encodeURIComponent(screenshot.artifactId)}/content`;
  const sourceLabel = screenshot.sourceTarget
    ? (resolveTargetLabel?.(screenshot.sourceTarget) ?? screenshot.sourceTarget)
    : undefined;

  return (
    <div className="failure-screenshot-card">
      <Image
        src={src}
        alt="Ảnh màn hình lúc gặp lỗi"
        width={76}
        height={48}
        style={{ objectFit: 'cover', borderRadius: 6 }}
      />
      <Space orientation="vertical" size={2} style={{ minWidth: 0 }}>
        {screenshot.shared ? (
          <>
            <Flex gap={4} align="center" wrap>
              <Tag color="default" style={{ marginInlineEnd: 0 }}>Ảnh dùng chung</Tag>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                Bấm ảnh để phóng to
              </Typography.Text>
            </Flex>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              Lỗi lặp lại — dùng chung ảnh từ tác vụ lỗi đầu tiên{sourceLabel ? ` (${sourceLabel})` : ''}, không phải ảnh chụp trực tiếp của tác vụ này.
            </Typography.Text>
          </>
        ) : (
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            Ảnh chụp màn hình lúc lỗi · Bấm ảnh để phóng to
          </Typography.Text>
        )}
      </Space>
    </div>
  );
}
