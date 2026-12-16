// 📁 src/Components/PrivateLayout.jsx
import React from 'react'
import { Outlet, Navigate, useLocation } from 'react-router-dom'
import { useAuth } from '@hooks/useAuth'
import SpinnerCentered from '@components/SpinnerCentered/SpinnerCentered'
import CustomHeader from '@components/CustomHeader'
import Footer from '@components/Footer'
import StorePausedGate from '@components/StorePausedGate'
import { ToastContainer, toast } from 'react-toastify'

const PrivateLayout = () => {
  const { isAuthenticated, isBlocked, isLoading } = useAuth()
  const location = useLocation()

  if (isLoading) return <SpinnerCentered />

  if (!isAuthenticated || isBlocked) {
    if (isBlocked) {
      toast.error('Tu cuenta ha sido bloqueada.')
    }
    // Se recuerda a dónde iba para llevarlo ahí después de iniciar sesión.
    return <Navigate to="/login" replace state={{ from: location.pathname + location.search }} />
  }

  return (
    <>
      <CustomHeader />
      <StorePausedGate>
        <Outlet />
      </StorePausedGate>
      <Footer />
      <ToastContainer
        position="top-right"
        autoClose={4000}
        hideProgressBar={false}
        newestOnTop
        closeOnClick
        pauseOnFocusLoss
        draggable
        pauseOnHover
        theme="light"
      />
    </>
  )
}

export default PrivateLayout
