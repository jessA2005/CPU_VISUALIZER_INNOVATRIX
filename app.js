(function () {
  "use strict";

  var form       = document.getElementById("login-form");
  var email      = document.getElementById("email");
  var password   = document.getElementById("password");
  var emailErr   = document.getElementById("email-error");
  var passErr    = document.getElementById("password-error");
  var btnEye     = document.getElementById("btn-eye");
  var btnGoogle  = document.getElementById("btn-google");
  var btnSubmit  = document.getElementById("btn-submit");
  var toastEl    = document.getElementById("toast");
  var forgotLink = document.getElementById("forgot-link");
  var btnGuest   = document.getElementById("btn-guest");
  var guestPanel = document.getElementById("guest-panel");
  var guestForm  = document.getElementById("guest-form");
  var guestName  = document.getElementById("guest-name");
  var guestErr   = document.getElementById("guest-error");

  var toastTimer = null;
  function showToast(message) {
    toastEl.textContent = message;
    toastEl.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      toastEl.classList.remove("show");
    }, 3200);
  }

  /* ---- Show / hide password ------------------------------------- */
  btnEye.addEventListener("click", function () {
    var showing = password.type === "text";
    password.type = showing ? "password" : "text";
    btnEye.setAttribute("aria-pressed", String(!showing));
    btnEye.setAttribute("aria-label", showing ? "Show password" : "Hide password");
    btnEye.querySelector(".eye-open").style.display = showing ? "block" : "none";
    btnEye.querySelector(".eye-closed").style.display = showing ? "none" : "block";
  });

  /* ---- Lightweight inline validation ------------------------------ */
  function emailLooksValid(v) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
  }

  function setFieldError(input, errorEl, message) {
    if (message) {
      input.classList.add("invalid");
      errorEl.textContent = message;
      errorEl.classList.add("show");
    } else {
      input.classList.remove("invalid");
      errorEl.textContent = "";
      errorEl.classList.remove("show");
    }
  }

  email.addEventListener("blur", function () {
    if (!email.value) return; // don't nag on an untouched field
    setFieldError(email, emailErr, emailLooksValid(email.value) ? "" : "Enter a valid email address.");
  });
  email.addEventListener("input", function () {
    if (email.classList.contains("invalid") && emailLooksValid(email.value)) {
      setFieldError(email, emailErr, "");
    }
  });

  password.addEventListener("blur", function () {
    if (!password.value) return;
    setFieldError(password, passErr, password.value.length >= 8 ? "" : "Use at least 8 characters.");
  });
  password.addEventListener("input", function () {
    if (password.classList.contains("invalid") && password.value.length >= 8) {
      setFieldError(password, passErr, "");
    }
  });

  /* ---- Submit ------------------------------------------------------ */
  form.addEventListener("submit", function (e) {
    e.preventDefault();

    var emailOk = emailLooksValid(email.value);
    var passOk = password.value.length >= 8;
    setFieldError(email, emailErr, emailOk ? "" : "Enter a valid email address.");
    setFieldError(password, passErr, passOk ? "" : "Use at least 8 characters.");
    if (!emailOk) { email.focus(); return; }
    if (!passOk) { password.focus(); return; }

    // No backend is wired up in this template — simulate a request so the
    // interaction feels real, then say so plainly instead of pretending.
    btnSubmit.classList.add("loading");
    btnSubmit.disabled = true;
    setTimeout(function () {
      btnSubmit.classList.remove("loading");
      btnSubmit.disabled = false;
      showToast("This is a demo — connect your auth provider to sign in for real.");
    }, 900);
  });

  btnGoogle.addEventListener("click", function () {
    showToast("Wire this up to your Google OAuth client to enable this button.");
  });

  /* ---- Continue as Guest ------------------------------------------- */
  btnGuest.addEventListener("click", function () {
    var opening = !guestPanel.classList.contains("open");
    guestPanel.classList.toggle("open", opening);
    btnGuest.setAttribute("aria-expanded", String(opening));
    if (opening) {
      // Wait for the expand transition so focus doesn't jump mid-animation.
      setTimeout(function () { guestName.focus(); }, 180);
    } else {
      setFieldError(guestName, guestErr, "");
    }
  });

  guestName.addEventListener("input", function () {
    if (guestName.classList.contains("invalid") && guestName.value.trim()) {
      setFieldError(guestName, guestErr, "");
    }
  });

  guestForm.addEventListener("submit", function (e) {
    e.preventDefault();
    var name = guestName.value.trim();
    if (!name) {
      setFieldError(guestName, guestErr, "Enter your name to continue.");
      guestName.focus();
      return;
    }
    setFieldError(guestName, guestErr, "");

    var goBtn = guestForm.querySelector(".btn-guest-go");
    goBtn.disabled = true;
    goBtn.textContent = "Continuing\u2026";

    // Only the name is kept — no account, no password, no other user data.
    // It travels purely via the URL to the next page; nothing is saved
    // between visits, so the login page is required every single time.
    window.location.href = "cpu-visualizer.html?guest=" + encodeURIComponent(name);
  });

  forgotLink.addEventListener("click", function (e) {
    e.preventDefault();
    showToast("Hook this up to your password-reset flow.");
  });
})();
