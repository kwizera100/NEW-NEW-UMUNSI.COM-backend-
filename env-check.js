require('dotenv').config({ path: '/home/umunsi/backend-api/.env' });

console.log('TOKEN=' + JSON.stringify(process.env.MAILTRAP_API_TOKEN));
console.log('SMTP_HOST=' + JSON.stringify(process.env.SMTP_HOST));
console.log('SMTP_USER=' + JSON.stringify(process.env.SMTP_USER));
console.log('MILESTONE_MAIL_PROVIDER=' + JSON.stringify(process.env.MILESTONE_MAIL_PROVIDER));
console.log('MILESTONE_RECIPIENT_MODE=' + JSON.stringify(process.env.MILESTONE_RECIPIENT_MODE));
