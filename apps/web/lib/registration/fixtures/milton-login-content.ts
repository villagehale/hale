/**
 * Snapshot of the Town of Milton PerfectMind login-content document (the public
 * JSON the sign-in page loads), trimmed to the registration lists. The reader
 * tests parse this. It is not a date catalog: production never imports it.
 */
export const MILTON_LOGIN_HTML = `<h1>Upcoming Registration Dates</h1>
<h2>2027 Winter Registered Programs</h2>
<ul>
<li>Online viewing begins at <strong>7:00am</strong> on <strong>November 24 (Tuesday)</strong></li>
<li>Registration opens at <strong>7:00am</strong> on <strong>December 1 (Tuesday)</strong> for Residents | <strong>December 3 (Thursday)</strong> for Non-Residents</li>
</ul>
<h2><br>
2027 Summer Camp Programs</h2>
<ul>
<li>Online viewing begins at <strong>7:00am</strong> on <strong>January 26 (Tuesday)</strong></li>
<li>Registration opens at <strong>7:00am</strong> on <strong>February 9 (Tuesday)</strong> for Residents | <strong>February 11 (Thursday)</strong> for Non-Residents</li>
</ul>`;

export const MILTON_LOGIN_JSON = JSON.stringify({
  backgroundElementContent: '<style>body{color:#fff}</style>',
  customContentElementContent: MILTON_LOGIN_HTML,
});
