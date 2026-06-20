// Entry point: this file boots React and renders <App /> into the #root div
// from index.html. You normally never touch this file — all the real logic
// lives in App.jsx.
import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App.jsx'
import './index.css'

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
