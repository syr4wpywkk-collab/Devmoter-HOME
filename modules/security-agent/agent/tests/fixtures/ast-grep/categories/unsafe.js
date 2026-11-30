localStorage.setItem("authToken", t);
https.request({ host, rejectUnauthorized: false });
jwt.sign(claims, key);
execFile("/bin/sh", ["-c", script]);
