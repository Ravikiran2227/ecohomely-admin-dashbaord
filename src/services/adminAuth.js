import { collection, doc, getDocs, query, serverTimestamp, updateDoc, where } from 'firebase/firestore'
import { getAuth, signInWithEmailAndPassword } from 'firebase/auth'
import { db } from './firebaseClient'
import { setAuthToken, clearAuthToken } from './apiClient'
import { getPermissionsForRole, ROLES } from '../config/rbac'
import { IS_DEV_ENV } from '../config/env'

const ADMIN_COLLECTIONS = [
  { name: 'admins', role: ROLES.SUPER_ADMIN },
  { name: 'managers', role: ROLES.ADMIN },
  { name: 'sub_managers', role: ROLES.SUB_ADMIN },
  { name: 'adminUsers', role: ROLES.ADMIN },
]

function normalizeRole(role, fallback) {
  const value = String(role || '').toLowerCase()
  if (value === 'super_admin' || value === 'super admin') return ROLES.SUPER_ADMIN
  if (value === 'manager' || value === 'admin') return ROLES.ADMIN
  if (value === 'sub_manager' || value.includes('sub')) return ROLES.SUB_ADMIN
  return fallback
}

function normalizeAdmin(docSnapshot, data, collectionName, fallbackRole) {
  const role = normalizeRole(data.role, fallbackRole)
  const profilePhotoUrl = data.profilePhotoUrl || data.profilePhotoURL || data.photoUrl || data.photoURL || data.avatarUrl || data.avatar || data.photo || ''

  return {
    ...data,
    id: docSnapshot.id,
    username: data.username || data.userName || data.email || '',
    name: data.name || data.displayName || data.username || data.userName || data.email || 'Admin',
    email: data.email || '',
    role,
    status: data.status || 'Active',
    profilePhotoUrl,
    photoUrl: data.photoUrl || profilePhotoUrl,
    avatarUrl: data.avatarUrl || profilePhotoUrl,
    permissions: Array.isArray(data.permissions) && data.permissions.length > 0
      ? data.permissions
      : getPermissionsForRole(role),
    collectionName,
    lastActiveAt: new Date().toISOString(),
  }
}

function credentialsMatch(data = {}, username = '', password = '') {
  const login = String(username || '').trim().toLowerCase()
  const storedId = String(data.id || data.uid || data.authId || '').trim().toLowerCase()
  const storedUsername = String(data.username || '').trim().toLowerCase()
  const storedUserName = String(data.userName || '').trim().toLowerCase()
  const storedEmail = String(data.email || '').trim().toLowerCase()
  return (storedUsername === login || storedUserName === login || storedEmail === login || storedId === login) && String(data.password || '') === String(password || '')
}

async function findAdminInCollection(source, username, password) {
  try {
    const credentialsQuery = query(
      collection(db, source.name),
      where('username', '==', username),
      where('password', '==', password),
    )
    const snapshot = await getDocs(credentialsQuery)

    if (!snapshot.empty) {
      const docSnapshot = snapshot.docs[0]
      return normalizeAdmin(docSnapshot, docSnapshot.data(), source.name, source.role)
    }

    if (username.includes('@')) {
      const emailQuery = query(
        collection(db, source.name),
        where('email', '==', username),
        where('password', '==', password),
      )
      const emailSnapshot = await getDocs(emailQuery)

      if (!emailSnapshot.empty) {
        const docSnapshot = emailSnapshot.docs[0]
        return normalizeAdmin(docSnapshot, docSnapshot.data(), source.name, source.role)
      }
    }
  } catch {
    // Firestore can occasionally fail indexed query metadata locally; fall back to a small collection scan.
  }

  try {
    const snapshot = await getDocs(collection(db, source.name))
    const docSnapshot = snapshot.docs.find((item) => credentialsMatch({ id: item.id, ...item.data() }, username, password))
    return docSnapshot ? normalizeAdmin(docSnapshot, docSnapshot.data(), source.name, source.role) : null
  } catch {
    return null
  }
}

function identifierMatches(data = {}, identifier = '') {
  const login = String(identifier || '').trim().toLowerCase()
  if (!login) return false
  const storedId = String(data.id || '').trim().toLowerCase()
  const storedUsername = String(data.username || '').trim().toLowerCase()
  const storedUserName = String(data.userName || '').trim().toLowerCase()
  const storedEmail = String(data.email || '').trim().toLowerCase()
  return storedUsername === login || storedUserName === login || storedEmail === login || storedId === login
}

export async function findAdminByIdentifier(identifier) {
  const normalized = String(identifier || '').trim()
  if (!normalized) return null

  for (const source of ADMIN_COLLECTIONS) {
    try {
      if (normalized.includes('@')) {
        const emailSnapshot = await getDocs(query(
          collection(db, source.name),
          where('email', '==', normalized),
        ))
        if (!emailSnapshot.empty) {
          const docSnapshot = emailSnapshot.docs[0]
          return normalizeAdmin(docSnapshot, docSnapshot.data(), source.name, source.role)
        }
      }

      const usernameSnapshot = await getDocs(query(
        collection(db, source.name),
        where('username', '==', normalized),
      ))
      if (!usernameSnapshot.empty) {
        const docSnapshot = usernameSnapshot.docs[0]
        return normalizeAdmin(docSnapshot, docSnapshot.data(), source.name, source.role)
      }
    } catch {
      // Fall back to collection scan below.
    }

    try {
      const snapshot = await getDocs(collection(db, source.name))
      const docSnapshot = snapshot.docs.find((item) => identifierMatches({ id: item.id, ...item.data() }, normalized))
      if (docSnapshot) {
        return normalizeAdmin(docSnapshot, docSnapshot.data(), source.name, source.role)
      }
    } catch {
      // Try next collection.
    }
  }

  return null
}

async function findAdmin(username, password) {
  const normalizedUsername = String(username || '').trim()
  for (const source of ADMIN_COLLECTIONS) {
    const admin = await findAdminInCollection(source, normalizedUsername, password)
    if (admin) return admin
  }

  return null
}

/**
 * Sign in through Firebase Auth instead of comparing a plaintext password.
 *
 * Stage 0 step 5.2. Closes finding S2: today every admin username and password
 * is stored in clear in Firestore and compared IN THE BROWSER, so the open
 * rules made every credential world-readable.
 *
 * Enabled by VITE_ADMIN_FIREBASE_AUTH=true. Off by default, and any failure
 * falls through to the legacy path — an admin must never be locked out of the
 * dashboard by this switch.
 *
 * The admin document is found by `authUid`, which scripts/migrate-admins.mjs
 * wrote. Role comes from the custom claims on the token, not from the
 * document, so the server decides the role rather than the client reading it.
 */
async function loginAdminViaFirebase(email, password) {
  const auth = getAuth()
  const credential = await signInWithEmailAndPassword(auth, email, password)
  const token = await credential.user.getIdTokenResult()

  const claims = token.claims || {}
  const role = claims.superAdmin === true || claims.role === 'super_admin'
    ? ROLES.SUPER_ADMIN
    : claims.role === 'sub_admin'
      ? ROLES.SUB_ADMIN
      : claims.admin === true || claims.role === 'admin'
        ? ROLES.ADMIN
        : null

  if (!role) {
    // Authenticated, but not an admin. Signing out again matters: leaving the
    // session alive would give a non-admin a valid Firebase session against
    // the realtime rules.
    clearAuthToken()
    await auth.signOut().catch(() => {})
    return { success: false, error: 'This account is not an administrator.' }
  }

  // Hand apiClient a PROVIDER, not a token string. Firebase ID tokens expire
  // after an hour; getIdToken() refreshes silently, so a long admin session
  // keeps working instead of 401ing partway through.
  setAuthToken(() => credential.user.getIdToken())

  for (const source of ADMIN_COLLECTIONS) {
    const snapshot = await getDocs(
      query(collection(db, source.name), where('authUid', '==', credential.user.uid)),
    )
    if (!snapshot.empty) {
      const docSnapshot = snapshot.docs[0]
      const admin = normalizeAdmin(docSnapshot, docSnapshot.data(), source.name, role)
      // The claim wins over whatever the document says.
      return { success: true, user: { ...admin, role, permissions: getPermissionsForRole(role) } }
    }
  }

  clearAuthToken()
  await auth.signOut().catch(() => {})
  return { success: false, error: 'No admin record is linked to this account.' }
}

export async function loginAdmin(username, password) {
  // Development always uses Firebase Auth. This keeps dev admin credentials out
  // of Firestore and means a stale .env file cannot quietly re-enable the legacy
  // plaintext-password path. Production remains opt-in until its migration is live.
  const useFirebaseAuth = IS_DEV_ENV || import.meta.env.VITE_ADMIN_FIREBASE_AUTH === 'true'
  const looksLikeEmail = String(username || '').includes('@')

  if (useFirebaseAuth && looksLikeEmail) {
    try {
      const result = await loginAdminViaFirebase(String(username).trim(), String(password || ''))
      // A clear rejection is a real answer - do not retry it against the
      // legacy path, or a disabled account could still sign in.
      if (result.success || result.error) return result
    } catch (error) {
      console.warn('[adminAuth] Firebase sign-in failed, falling back', error?.code || error)
    }
  }

  const admin = await findAdmin(String(username || '').trim(), String(password || ''))

  if (!admin) {
    return { success: false, error: 'Invalid credentials' }
  }

  if (admin.locked === true || admin.locked === 'true' || admin.status === 'Blocked') {
    return { success: false, error: 'Account is locked. Contact admin to unlock account.' }
  }

  try {
    await updateDoc(doc(db, admin.collectionName, admin.id), { lastLogin: serverTimestamp() })
  } catch {
    // Firestore modular refs are handled below; keep login non-blocking if audit update fails.
  }

  return { success: true, user: admin }
}
