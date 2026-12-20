// Public menu cycles from the two failed automatic calls. Keep the one-time MGM greeting separate.
export const objective = "Find out whether the hotel's gym currently has a Peloton bike available for guests to use.";
export const mgmIntro = "Thank you for calling the MGM Grand. This call may be monitored and recorded for quality assurance purposes. ";
export const mgm = "For room reservations, please press one. For restaurant and show reservations, or concierge services, please press two. To reach a hotel guest, or speak with the operator, please press zero.";
export const fairmont = "Thank you for calling Fairmont San Francisco. Please listen to the following menu options to be directed to the department you are looking for. If you already know your party's extension, you may dial it at any time. For general hotel information and valet inquiries, please press 1. For all dining inquiries for Laurel Court, Afternoon Tea, Tonga Room, or Holidays, please press 2. Questions on your invoice and billing, please press 3. For lost and found and security, please press 4. For valet car retrievals, please press 5. To create or modify room reservations, please press 6. For sales, please press 7. For talent and cultures, please press 8. For the hotel operator, please press 9. To repeat these options, please press zero.";
export const hotels = [
  { name: "MGM Grand", intro: mgmIntro, menu: mgm, quote: "For restaurant and show reservations, or concierge services, please press two.", destination: "concierge services", keys: "2" },
  { name: "Fairmont San Francisco", intro: "", menu: fairmont, quote: "For general hotel information and valet inquiries, please press 1.", destination: "general hotel information", keys: "1" },
];
