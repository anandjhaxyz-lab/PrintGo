import React from 'react';
import { Mail } from 'lucide-react';

const SUPPORT_EMAIL = 'palakurthymandal@gmail.com';

const ContactUs = () => (
  <div style={{ padding: '2rem 1rem', maxWidth: 700, margin: '0 auto', width: '100%' }}>
    <div className="glass-panel animate-fade-in">
      <h1 className="text-2xl font-bold mb-6">Contact S3K</h1>
      <p className="text-muted mb-6" style={{ lineHeight: 1.7 }}>
        For help with document uploads, print settings, payments or print jobs, contact S3K support by email.
      </p>
      <a href={'mailto:' + SUPPORT_EMAIL} className="flex items-center gap-3" style={{ padding: '1rem', background: 'var(--gray-50)', borderRadius: 'var(--radius-md)', color: 'inherit', textDecoration: 'none' }}>
        <div className="stat-icon" style={{ background: 'var(--primary-50)', width: 40, height: 40 }}>
          <Mail size={18} style={{ color: 'var(--primary-color)' }} />
        </div>
        <div>
          <p className="text-xs text-muted">Customer Support Email</p>
          <p className="font-semibold text-sm">{SUPPORT_EMAIL}</p>
        </div>
      </a>
    </div>
  </div>
);

export default ContactUs;
