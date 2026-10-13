export default function PrivacyPolicyPage() {
  return (
    <main className="max-w-3xl mx-auto px-6 py-12 text-slate-800 dark:text-slate-100 font-sans">
      <h1 className="text-3xl font-bold mb-4">Privacy Policy</h1>
      <p className="text-sm text-slate-500 mb-8">Last updated: October 2026</p>

      <section className="space-y-6 text-sm leading-relaxed">
        <div>
          <h2 className="text-lg font-semibold mb-2">1. Overview</h2>
          <p>
            This Privacy Policy explains how our WhatsApp CRM collects, uses, and safeguards information when communicating with property clients and prospective buyers.
          </p>
        </div>

        <div>
          <h2 className="text-lg font-semibold mb-2">2. Information We Collect</h2>
          <p>
            When you contact us via WhatsApp, we collect your phone number, name, and property inquiry details to assist with your real estate requests.
          </p>
        </div>

        <div>
          <h2 className="text-lg font-semibold mb-2">3. How We Use Your Information</h2>
          <p>
            Your information is used strictly to provide customer service, schedule property visits, and send relevant property details. We do not sell personal data to third parties.
          </p>
        </div>

        <div>
          <h2 className="text-lg font-semibold mb-2">4. WhatsApp Cloud API & Security</h2>
          <p>
            Communications are handled via Meta’s official WhatsApp Cloud API adhering to Meta’s security standards.
          </p>
        </div>
      </section>
    </main>
  );
}
