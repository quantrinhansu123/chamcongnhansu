import { useEffect, useMemo, useState } from 'react'
import {
  Button, InlineNotification, Table, TableBody, TableCell, TableContainer, TableHead, TableHeader, TableRow, Tag, TextInput,
} from '@carbon/react'
import { ApiError, getEmployees } from '../services/api'
import type { EmployeeAttendance } from '../types/face'

interface PersonnelListProps {
  onReenroll: (employee: EmployeeAttendance) => void
  onRequestAdminLogin?: () => void
}

export function PersonnelList({ onReenroll, onRequestAdminLogin }: PersonnelListProps) {
  const [employees, setEmployees] = useState<EmployeeAttendance[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [needsAdmin, setNeedsAdmin] = useState(false)
  const [query, setQuery] = useState('')
  const [reload, setReload] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    const load = async () => {
      setLoading(true)
      setError('')
      setNeedsAdmin(false)
      try {
        const result = await getEmployees(controller.signal)
        if (!controller.signal.aborted) setEmployees(result)
      } catch (err) {
        if (controller.signal.aborted) return
        setEmployees([])
        const adminRequired = err instanceof ApiError && err.status === 403 && err.code === 'admin_required'
        setNeedsAdmin(adminRequired)
        setError(
          adminRequired
            ? 'Cần đăng nhập quản trị để xem danh sách nhân sự.'
            : err instanceof Error
              ? err.message
              : 'Không tải được danh sách nhân sự.',
        )
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    }
    // oxlint-disable-next-line react/set-state-in-effect
    void load()
    return () => controller.abort()
  }, [reload])

  const search = query.trim().toLocaleLowerCase('vi-VN')
  const visible = useMemo(
    () => employees.filter(employee => `${employee.name} ${employee.employee_id}`.toLocaleLowerCase('vi-VN').includes(search)),
    [employees, search],
  )

  return (
    <section className="panel" aria-labelledby="personnel-title">
      <div className="panel-header">
        <div>
          <h2 id="personnel-title">Danh sách nhân sự</h2>
          <p>Toàn bộ nhân viên đã đăng ký khuôn mặt trong hệ thống.</p>
        </div>
        <span className="step-pill">Quyền quản trị</span>
      </div>

      <form className="personnel-filters" onSubmit={event => { event.preventDefault(); setReload(value => value + 1) }}>
        <TextInput
          id="personnel-search"
          type="search"
          labelText="Tìm nhân sự"
          placeholder="Nhập tên hoặc mã nhân viên"
          value={query}
          onChange={event => setQuery(event.target.value)}
        />
        <Button kind="primary" size="md" type="submit" disabled={loading}>Làm mới</Button>
      </form>

      <div role="status" aria-live="polite">
        {loading ? <p className="records-note">Đang tải danh sách nhân sự…</p> : null}
        {!loading && !error && employees.length > 0 ? (
          <p className="records-note">{visible.length} / {employees.length} nhân sự</p>
        ) : null}
        {!loading && !error && employees.length === 0 ? (
          <p className="records-note records-empty">Chưa có nhân viên được đăng ký.</p>
        ) : null}
        {!loading && !error && employees.length > 0 && visible.length === 0 ? (
          <p className="records-note records-empty">Không tìm thấy nhân sự phù hợp.</p>
        ) : null}
      </div>

      {error ? (
        <div className="personnel-error">
          <InlineNotification kind="error" role="alert" title="Không tải được danh sách" subtitle={error} hideCloseButton lowContrast />
          {needsAdmin && onRequestAdminLogin ? (
            <Button kind="primary" size="md" type="button" onClick={onRequestAdminLogin}>Đăng nhập quản trị</Button>
          ) : null}
        </div>
      ) : null}

      {visible.length > 0 ? (
        <TableContainer className="records-table personnel-table">
          <Table size="lg" aria-label="Danh sách nhân sự">
            <TableHead>
              <TableRow>
                <TableHeader>Mã NV</TableHeader>
                <TableHeader>Họ và tên</TableHeader>
                <TableHeader>Khuôn mặt</TableHeader>
                <TableHeader>Thao tác</TableHeader>
              </TableRow>
            </TableHead>
            <TableBody>
              {visible.map(employee => (
                <TableRow key={employee.employee_id}>
                  <TableCell data-label="Mã NV">{employee.employee_id}</TableCell>
                  <TableCell data-label="Họ và tên">{employee.name}</TableCell>
                  <TableCell data-label="Khuôn mặt">
                    {employee.requires_reenrollment
                      ? <Tag type="warm-gray" size="md">Cần cập nhật</Tag>
                      : <Tag type="green" size="md">Đã đăng ký</Tag>}
                  </TableCell>
                  <TableCell data-label="Thao tác">
                    <Button kind="ghost" size="sm" type="button" onClick={() => onReenroll(employee)}>Cập nhật ảnh</Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableContainer>
      ) : null}
    </section>
  )
}
