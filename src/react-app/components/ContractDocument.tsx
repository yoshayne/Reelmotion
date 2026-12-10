// Renders agreement HTML produced by the server's contract template (user input is escaped there).
export default function ContractDocument({ html }: { html: string }) {
  return (
    <div className="contract-doc rounded-xl bg-white text-gray-900 p-5 sm:p-8 overflow-x-auto">
      <style>{`
        .contract-doc h1 { font-size: 1.5rem; font-weight: 900; margin: 0 0 .25rem; letter-spacing: -0.02em; }
        .contract-doc .meta { color: #6b7280; font-size: .8rem; margin-bottom: 1.25rem; }
        .contract-doc h2 { font-size: 1.05rem; font-weight: 800; margin: 1.5rem 0 .5rem; }
        .contract-doc p, .contract-doc li { font-size: .92rem; line-height: 1.6; }
        .contract-doc ol { list-style: decimal; padding-left: 1.4rem; display: grid; gap: .45rem; }
        .contract-doc table.terms { width: 100%; border-collapse: collapse; font-size: .9rem; }
        .contract-doc table.terms th, .contract-doc table.terms td { border: 1px solid #e5e7eb; padding: .45rem .6rem; text-align: left; vertical-align: top; }
        .contract-doc table.terms th { width: 42%; background: #f9fafb; font-weight: 600; }
        .contract-doc .blank { background: #fef3c7; padding: 0 .25rem; border-radius: 3px; color: #92400e; }
      `}</style>
      <div dangerouslySetInnerHTML={{ __html: html }} />
    </div>
  );
}
