import { createRouter, createWebHistory } from 'vue-router'
import { useAuth } from '@/features/auth/composables/useAuth'
import { ADMIN_HOME, adminMayOpen, homePathFor, isAdmin } from '@/lib/roles'
import LoginPage from '../pages/LoginPage.vue'
import ExtensionWebViewPage from '../pages/ExtensionWebViewPage.vue'
import DashboardPage from '../pages/DashboardPage.vue'
import MainLayout from '../layouts/MainLayout.vue'
import {
  OfficeDocumentsPage,
  DiscardedTasksPage,
  IngestMonitorPage,
  ConnectorsPage,
  OrganizationDepartmentsPage,
  DepartmentDetailPage,
  MyDepartmentPage,
  OrganizationsPage,
  SettingsPage,
  AssignmentPage,
  PerformancePage,
  UsersPage,
  OverdueReportPage,
  LateAssignmentsPage,
  StatisticsPage,
  CommuneReportsPage,
  OAuthConsentPage,
} from './page-loaders'

const routes = [
  {
    path: '/',
    redirect: '/login',
  },
  {
    path: '/login',
    name: 'Login',
    component: LoginPage,
    meta: { public: true },
  },
  {
    path: '/extension',
    name: 'ExtensionWebView',
    component: ExtensionWebViewPage,
    meta: { public: true },
  },
  {
    // OAuth consent for Claude (AD-58): standalone page, back here after login.
    path: '/connect/consent/:requestId',
    name: 'OAuthConsent',
    component: OAuthConsentPage,
    meta: { requiresAuth: true },
  },
  {
    path: '/presentations',
    beforeEnter() {
      window.location.replace('/presentations/' + window.location.hash)
    },
    meta: { public: true },
  },

  {
    path: '/',
    component: MainLayout,
    meta: { requiresAuth: true },
    children: [
      {
        path: 'dashboard',
        name: 'Dashboard',
        component: DashboardPage,
        meta: { requiresAuth: true },
      },
      {
        path: 'schedule',
        name: 'Schedule',
        redirect: '/assignments',
      },
      {
        path: 'assignments',
        name: 'Assignments',
        component: AssignmentPage,
        meta: { requiresAuth: true, roles: ['OFFICE_CHIEF', 'SUPERVISOR', 'COMMUNE_LEADER', 'DEPARTMENT_LEADER', 'SPECIALIST'] },
      },
      {
        path: 'performance',
        name: 'Performance',
        component: PerformancePage,
        meta: { requiresAuth: true, roles: ['OFFICE_CHIEF', 'SUPERVISOR', 'COMMUNE_LEADER', 'DEPARTMENT_LEADER', 'SPECIALIST'] },
      },
      {
        path: 'assignment',
        redirect: '/assignments',
      },
      {
        path: 'users',
        name: 'Users',
        component: UsersPage,
        meta: { requiresAuth: true, roles: ['ADMIN', 'OFFICE_CHIEF'] },
      },
      {
        path: 'organizations',
        name: 'Organizations',
        component: OrganizationsPage,
        meta: { requiresAuth: true, roles: ['ADMIN', 'OFFICE_CHIEF', 'COMMUNE_LEADER'] },
      },
      {
        path: 'organizations/:organizationId',
        redirect: (to) => `/organizations/${to.params.organizationId}/departments`,
      },
      {
        path: 'organizations/:organizationId/departments',
        name: 'OrganizationDepartments',
        component: OrganizationDepartmentsPage,
        meta: { requiresAuth: true, roles: ['ADMIN', 'OFFICE_CHIEF', 'COMMUNE_LEADER'] },
      },
      {
        path: 'organizations/:organizationId/departments/:departmentId',
        name: 'DepartmentDetail',
        component: DepartmentDetailPage,
        meta: { requiresAuth: true, roles: ['ADMIN', 'OFFICE_CHIEF', 'COMMUNE_LEADER', 'DEPARTMENT_LEADER'] },
      },
      {
        path: 'my-department',
        name: 'MyDepartment',
        component: MyDepartmentPage,
        meta: { requiresAuth: true, roles: ['DEPARTMENT_LEADER'] },
      },
      {
        path: 'work-declarations',
        name: 'WorkDeclarations',
        redirect: '/assignments',
      },
      {
        path: 'work-declarations/:workDeclarationId',
        name: 'WorkDeclarationDetail',
        redirect: '/assignments',
      },
      {
        path: 'tasks/:taskId?',
        redirect: '/assignments',
      },
      {
        path: 'office-documents',
        name: 'OfficeDocuments',
        component: OfficeDocumentsPage,
        meta: { requiresAuth: true, roles: ['OFFICE_CHIEF', 'SUPERVISOR', 'COMMUNE_LEADER', 'DEPARTMENT_LEADER', 'SPECIALIST'] },
      },
      {
        path: 'discarded-tasks',
        name: 'DiscardedTasks',
        component: DiscardedTasksPage,
        meta: { requiresAuth: true, roles: ['OFFICE_CHIEF', 'SUPERVISOR', 'COMMUNE_LEADER', 'DEPARTMENT_LEADER', 'SPECIALIST'] },
      },
      {
        path: 'connectors', name: 'Connectors', component: ConnectorsPage,
        meta: { requiresAuth: true, roles: ['ADMIN'] },
      },
      {
        path: 'ingest-monitor',
        name: 'IngestMonitor',
        component: IngestMonitorPage,
        meta: { requiresAuth: true, roles: ['ADMIN'] },
      },
      {
        path: 'notifications',
        name: 'Notifications',
        redirect: '/dashboard',
      },
      {
        path: 'reports',
        name: 'Reports',
        component: OverdueReportPage,
        meta: { requiresAuth: true, roles: ['OFFICE_CHIEF', 'SUPERVISOR', 'COMMUNE_LEADER', 'DEPARTMENT_LEADER'] },
      },
      {
        path: 'late-assignments',
        name: 'LateAssignments',
        component: LateAssignmentsPage,
        meta: { requiresAuth: true, roles: ['OFFICE_CHIEF', 'SUPERVISOR', 'COMMUNE_LEADER', 'DEPARTMENT_LEADER'] },
      },
      {
        path: 'commune-reports',
        name: 'CommuneReports',
        component: CommuneReportsPage,
        meta: { requiresAuth: true, roles: ['OFFICE_CHIEF', 'SUPERVISOR', 'COMMUNE_LEADER', 'DEPARTMENT_LEADER', 'SPECIALIST'] },
      },
      {
        path: 'statistics',
        redirect: '/dashboard',
      },
      {
        path: 'settings',
        name: 'Settings',
        component: SettingsPage,
        meta: { requiresAuth: true },
      },
    ],
  },
]

export const router = createRouter({
  history: createWebHistory(),
  routes,
})

router.beforeEach(async (to) => {
  const { user, loadMe } = useAuth()
  const currentUser = to.path === '/login'
    ? await loadMe({ force: true }).catch(() => null)
    : user.value || await loadMe().catch(() => null)

  if (!to.meta.requiresAuth) {
    if (to.path === '/login' && currentUser) return homePathFor(currentUser.role)
    return true
  }

  if (!currentUser) return { path: '/login', query: { redirect: to.fullPath } }

  // ADMIN only runs the system; the working pages are not for it.
  if (isAdmin(currentUser.role) && !adminMayOpen(to.path)) return ADMIN_HOME

  const allowedRoles = to.meta.roles
  if (Array.isArray(allowedRoles) && allowedRoles.length > 0) {
    const roleCode = currentUser.role?.code
    if (!allowedRoles.includes(roleCode)) return homePathFor(currentUser.role)
  }

  return true
})
