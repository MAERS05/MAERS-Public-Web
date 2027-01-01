/** 管理后台的浏览器入口，挂载密码验证界面。 */

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@/index.css'
import { AdminEntry } from './admin-entry'

createRoot(document.getElementById('root')!).render(<StrictMode><AdminEntry /></StrictMode>)
