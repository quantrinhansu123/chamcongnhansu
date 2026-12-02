import { useState } from 'react'
import {
  Breadcrumb, BreadcrumbItem, Button, Column, Content, Grid, Header,
  HeaderMenuButton, InlineNotification, Modal, PasswordInput, SideNav, SideNavItems, SideNavLink, SkipToContent,
} from '@carbon/react'
import { AttendanceTab } from './components/AttendanceTab'
import { AttendanceRecordsList } from './components/AttendanceRecordsList'
import { PersonnelList } from './components/PersonnelList'
import { EnrollmentTab } from './components/EnrollmentTab'
import { SessionGate, type SessionControls } from './components/SessionGate'
import type { EmployeeAttendance, Session } from './types/face'
import './App.css'

type ActiveTab = 'enrollment' | 'attendance' | 'records' | 'personnel'

const TITLES: Record<ActiveTab, string> = {
  attendance: 'Chấm công',
  records: 'Danh sách chấm công',
  enrollment: 'Đăng ký nhân viên',
  personnel: 'Danh sách nhân sự',
}
const INTROS: Record<ActiveTab, string> = {
  attendance: 'Quét khuôn mặt bằng Nhận diện AI để chấm công vào/ra và xem lịch sử chấm công của riêng bạn.',
  records: 'Xem toàn bộ các lượt chấm công đã lưu theo ngày.',
  enrollment: 'Thêm hồ sơ khuôn mặt để nhân viên bắt đầu chấm công.',
  personnel: 'Nhân viên đã đăng ký trong hệ thống.',
}

function App() {
  return (
    <SessionGate>
      {(session, controls) => <Workspace key={session.role} session={session} controls={controls} />}
    </SessionGate>
  )
}

function Workspace({ session, controls }: { session: Session; controls: SessionControls }) {
  const [activeTab, setActiveTab] = useState<ActiveTab>('attendance')
  const [menuOpen, setMenuOpen] = useState(false)
  const [editing, setEditing] = useState<EmployeeAttendance | null>(null)
  const [adminModalOpen, setAdminModalOpen] = useState(false)
  const [adminKey, setAdminKey] = useState('')
  const [adminError, setAdminError] = useState('')
  const [adminBusy, setAdminBusy] = useState(false)
  const title = TITLES[activeTab]

  const navigate = (tab: ActiveTab) => {
    setActiveTab(tab)
    setMenuOpen(false)
    setEditing(null)
  }

  const openAdminModal = () => {
    setMenuOpen(false)
    setAdminKey('')
    setAdminError('')
    setAdminModalOpen(true)
  }

  const closeAdminModal = () => {
    if (adminBusy) return
    setAdminModalOpen(false)
    setAdminKey('')
    setAdminError('')
  }

  const submitAdminLogin = async () => {
    if (adminBusy) return
    setAdminBusy(true)
    setAdminError('')
    try {
      await controls.authenticateAdmin(adminKey)
      setAdminModalOpen(false)
      setAdminKey('')
    } catch (err) {
      setAdminError(err instanceof Error ? err.message : 'Không thể xác thực quyền quản trị.')
    } finally {
      setAdminBusy(false)
    }
  }

  return (
    <div className="app-shell">
      <Header aria-label="Việt Nhật IPT" className="app-header">
        <SkipToContent href="#main-content">Đến nội dung chính</SkipToContent>
        <HeaderMenuButton
          aria-label={menuOpen ? 'Đóng menu' : 'Mở menu'}
          isActive={menuOpen}
          onClick={() => setMenuOpen(!menuOpen)}
        />
        <img className="header-logo" src="/brand-viet-nhat.jpg" alt="Việt Nhật IPT" />
        <SideNav
          aria-label="Điều hướng chính"
          expanded={menuOpen}
          onToggle={() => setMenuOpen(false)}
          onOverlayClick={() => setMenuOpen(false)}
          onSideNavBlur={() => setMenuOpen(false)}
          className="app-sidebar"
        >
          <div className="sidebar-heading">
            <img className="brand-logo" src="/brand-viet-nhat.jpg" alt="Logo chấm công" />
            <span>KHÔNG GIAN LÀM VIỆC</span>
          </div>
          <SideNavItems>
            <SideNavLink as="button" type="button" tabIndex={0} aria-current={activeTab === 'attendance' ? 'page' : undefined} isActive={activeTab === 'attendance'} onClick={() => navigate('attendance')}>
              Chấm công
            </SideNavLink>
            {session.role === 'admin' ? <SideNavLink as="button" type="button" tabIndex={0} aria-current={activeTab === 'records' ? 'page' : undefined} isActive={activeTab === 'records'} onClick={() => navigate('records')}>
              Danh sách chấm công
            </SideNavLink> : null}
            {session.role === 'admin' ? <SideNavLink as="button" type="button" tabIndex={0} aria-current={activeTab === 'enrollment' ? 'page' : undefined} isActive={activeTab === 'enrollment'} onClick={() => navigate('enrollment')}>
              Đăng ký nhân viên
            </SideNavLink> : null}
            {session.role === 'admin' ? <SideNavLink as="button" type="button" tabIndex={0} aria-current={activeTab === 'personnel' ? 'page' : undefined} isActive={activeTab === 'personnel'} onClick={() => navigate('personnel')}>
              Danh sách nhân sự
            </SideNavLink> : null}
          </SideNavItems>
          <div className="sidebar-note">
            <strong>{session.role === 'admin' ? 'Chế độ quản trị' : 'Trạm chấm công (Kiosk)'}</strong>
            <p>{session.role === 'admin' ? 'Đang mở đầy đủ chức năng quản trị.' : 'Quét khuôn mặt để vào đúng hồ sơ của bạn.'}</p>
            <span>Múi giờ Việt Nam · UTC+7</span>
            {session.authentication_required ? (
              <div className="sidebar-auth-actions">
                {session.role === 'kiosk' ? (
                  <Button kind="tertiary" size="sm" type="button" onClick={openAdminModal}>
                    Đăng nhập quản trị
                  </Button>
                ) : (
                  <Button kind="ghost" size="sm" type="button" onClick={() => void controls.logout()}>
                    Đăng xuất quản trị
                  </Button>
                )}
                {session.role === 'kiosk' && controls.hasStoredKey ? (
                  <Button kind="ghost" size="sm" type="button" onClick={() => void controls.logout()}>
                    Khóa phiên truy cập
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>
        </SideNav>
      </Header>

      <Content id="main-content" className="main-content" tabIndex={-1}>
        <Grid fullWidth className="page-grid">
          <Column sm={4} md={8} lg={16}>
            <Breadcrumb noTrailingSlash aria-label="Đường dẫn">
              <BreadcrumbItem>Không gian làm việc</BreadcrumbItem>
              <BreadcrumbItem isCurrentPage>{title}</BreadcrumbItem>
            </Breadcrumb>
            <section className="intro" aria-labelledby="page-title">
              <div>
                <h1 id="page-title">{title}</h1>
                <p className="intro-copy">{INTROS[activeTab]}</p>
              </div>
              <span className="page-label">Việt Nhật IPT / Nhân sự</span>
            </section>
            <div className="workspace">
              {session.role === 'kiosk' && controls.adminPromptNotice ? (
                <div className="admin-notice-banner">
                  <InlineNotification
                    kind="info"
                    role="status"
                    title="Cần quyền quản trị"
                    subtitle={controls.adminPromptNotice}
                    onCloseButtonClick={controls.clearAdminPromptNotice}
                    lowContrast
                  />
                  {session.authentication_required ? (
                    <Button kind="primary" size="sm" type="button" onClick={openAdminModal}>
                      Đăng nhập quản trị
                    </Button>
                  ) : null}
                </div>
              ) : null}
              {session.role === 'admin' && activeTab === 'enrollment' ? (
                <EnrollmentTab employee={editing} onEnrolled={() => navigate('attendance')} />
              ) : session.role === 'admin' && activeTab === 'records' ? (
                <AttendanceRecordsList canChooseDates />
              ) : session.role === 'admin' && activeTab === 'personnel' ? (
                <PersonnelList
                  onReenroll={employee => { setEditing(employee); setActiveTab('enrollment') }}
                  onRequestAdminLogin={session.authentication_required ? openAdminModal : undefined}
                />
              ) : (
                <AttendanceTab onEnroll={session.role === 'admin' ? () => navigate('enrollment') : undefined} />
              )}
            </div>
            <footer className="app-footer">
              <span>Xác minh khuôn mặt thật trước khi ghi công.</span>
              <span>Giờ chấm công được ghi từ máy chủ.</span>
            </footer>
          </Column>
        </Grid>
      </Content>

      <Modal
        open={adminModalOpen}
        modalHeading="Đăng nhập quản trị"
        primaryButtonText={adminBusy ? 'Đang xác thực…' : 'Đăng nhập'}
        secondaryButtonText="Hủy"
        primaryButtonDisabled={adminBusy || !adminKey.trim()}
        onRequestClose={closeAdminModal}
        onRequestSubmit={() => void submitAdminLogin()}
        size="sm"
      >
        <form
          className="admin-login-form"
          onSubmit={event => {
            event.preventDefault()
            void submitAdminLogin()
          }}
        >
          <p>Nhập mã quản trị từ cấu hình máy chủ (<code>FACE_ADMIN_API_KEY</code>) để xem toàn bộ danh sách và quản lý nhân sự.</p>
          <PasswordInput
            id="admin-access-key"
            labelText="Mã quản trị"
            value={adminKey}
            autoComplete="off"
            disabled={adminBusy}
            onChange={event => setAdminKey(event.target.value)}
            hidePasswordLabel="Ẩn mã quản trị"
            showPasswordLabel="Hiện mã quản trị"
          />
          {adminError ? (
            <InlineNotification kind="error" role="alert" title="Chưa xác thực được" subtitle={adminError} hideCloseButton lowContrast />
          ) : null}
        </form>
      </Modal>
    </div>
  )
}

export default App
