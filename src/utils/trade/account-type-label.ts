/**
 * Get the display label for an account/applicant type.
 */
export function getAccountTypeLabel(type: string | null | undefined): string {
  if (type === null || type === undefined) {
    return '';
  }
  
  const typeMap: Record<string, string> = {
    doctor: 'Doctor',
    pharmacy: 'Pharmacy',
    retailer: 'Retailer',
    wholesaler: 'Wholesaler/Distributor',
    hospital: 'Hospital',
  };
  
  return typeMap[type] || type;
}
