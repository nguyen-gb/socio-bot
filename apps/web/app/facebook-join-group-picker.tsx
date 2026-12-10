'use client';

import { useEffect, useMemo } from 'react';
import { Button, Form, Select, Space, Typography } from 'antd';
import {
  JOIN_GROUPS_MAX,
  joinGroupChunks,
  joinGroupOptions,
  matchingJoinGroupChunkIndex,
  resolveJoinGroupUrls,
  type JoinSourceGroup,
  type JoinGroupValues,
} from '../lib/facebook-join-groups';

export function FacebookJoinGroupPicker({ groups, loading }: { groups: JoinSourceGroup[]; loading: boolean }) {
  const form = Form.useFormInstance<JoinGroupValues>();
  const sourceIds = Form.useWatch('joinSourceAccountIds', form) as string[] | undefined;
  const selected = Form.useWatch('joinSelectedGroupUrls', form) as string[] | undefined;
  const sources = useMemo(() => {
    // /facebook/groups already scopes memberships to Facebook and the workspace;
    // its nested account intentionally only contains id/username, not status.
    const profiles = new Map<string, JoinSourceGroup[]>();
    for (const group of groups) {
      const rows = profiles.get(group.accountId) ?? [];
      rows.push(group);
      profiles.set(group.accountId, rows);
    }
    return [...profiles].map(([id, rows]) => ({ value: id,
      label: `${rows[0]!.account.username ?? id} (${joinGroupOptions(rows, [id]).length} nhóm)` }))
      .sort((a, b) => a.label.localeCompare(b.label, 'vi'));
  }, [groups]);
  const options = useMemo(() => joinGroupOptions(groups, sourceIds ?? []), [groups, sourceIds]);
  const chunks = useMemo(() => joinGroupChunks(options), [options]);
  const activeChunkIndex = useMemo(() => matchingJoinGroupChunkIndex(selected, chunks), [selected, chunks]);

  const selectUrls = (urls: string[]) => {
    form.setFieldValue('joinSelectedGroupUrls', urls);
    void form.validateFields(['joinSelectedGroupUrls']).catch(() => undefined);
  };

  useEffect(() => {
    if (loading) return;
    const available = new Set(options.map(option => option.value));
    if (selected?.some(url => !available.has(url))) {
      form.setFieldValue('joinSelectedGroupUrls', selected.filter(url => available.has(url)));
    }
  }, [options, selected, form, loading]);

  return <>
    <Form.Item name="joinSourceAccountIds" label="Profile nguồn lấy danh sách nhóm"
      extra="Chỉ lấy dữ liệu đã đồng bộ, không mở browser của profile nguồn. Profile thực hiện campaign được chọn riêng ở phía trên."
      rules={[{ required: true, type: 'array', min: 1, message: 'Chọn ít nhất một profile nguồn' }]}>
      <Select mode="multiple" allowClear showSearch optionFilterProp="label" maxTagCount="responsive" loading={loading}
        options={sources} placeholder="Chọn một hoặc nhiều profile đã đồng bộ nhóm"
        notFoundContent={loading ? 'Đang tải…' : 'Chưa có nhóm đã đồng bộ. Hãy đồng bộ nhóm trước.'} />
    </Form.Item>
    <Form.Item name="joinSelectedGroupUrls" label="Nhóm cần tham gia"
      extra="Nhóm trùng giữa các profile nguồn chỉ xuất hiện một lần. Đổi profile nguồn sẽ bỏ chọn những nhóm không còn thuộc nguồn đó."
      rules={[{ validator: async (_, value: string[] | undefined) => {
        if (loading) throw new Error('Đang tải danh sách nhóm, vui lòng đợi.');
        resolveJoinGroupUrls({ joinSource: 'SYNCED', joinSourceAccountIds: sourceIds, joinSelectedGroupUrls: value }, groups);
      } }]}>
      <Select mode="multiple" allowClear showSearch optionFilterProp="searchText" maxTagCount="responsive" maxCount={JOIN_GROUPS_MAX}
        disabled={!sourceIds?.length || loading} loading={loading} options={options} placeholder="Tìm theo tên nhóm, link hoặc profile nguồn"
        notFoundContent={sourceIds?.length ? 'Không có nhóm hợp lệ trong nguồn đã chọn.' : 'Chọn profile nguồn trước.'} />
    </Form.Item>
    <Space wrap style={{ marginBottom: 24 }}>
      {options.length <= JOIN_GROUPS_MAX ? (
        <Button size="small" disabled={loading || !options.length}
          onClick={() => selectUrls(options.map(option => option.value))}>Chọn tất cả ({options.length})</Button>
      ) : chunks.length <= 8 ? (
        chunks.map(chunk => (
          <Button key={chunk.index} size="small" disabled={loading}
            type={activeChunkIndex === chunk.index ? 'primary' : 'default'}
            onClick={() => selectUrls(chunk.urls)}>
            {chunk.label}
          </Button>
        ))
      ) : (
        <Select size="small" style={{ minWidth: 220 }} disabled={loading}
          placeholder={`Chọn nhanh theo phần (${JOIN_GROUPS_MAX} nhóm)`}
          value={activeChunkIndex}
          onChange={(index) => {
            const chunk = chunks.find(item => item.index === index);
            if (chunk) selectUrls(chunk.urls);
          }}
          options={chunks.map(chunk => ({ value: chunk.index, label: `${chunk.label} · ${chunk.urls.length} nhóm` }))} />
      )}
      <Button size="small" disabled={!selected?.length} onClick={() => selectUrls([])}>Bỏ chọn</Button>
      <Typography.Text type="secondary">
        Đã chọn {selected?.length ?? 0}/{JOIN_GROUPS_MAX} nhóm
        {chunks.length > 1 ? ` · Tổng ${options.length} nhóm (${chunks.length} phần, mỗi phần tối đa ${JOIN_GROUPS_MAX} nhóm)` : ''}
      </Typography.Text>
    </Space>
  </>;
}
