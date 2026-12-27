const menu = document.getElementById("menu");
const nav = document.getElementById("nav");
menu.addEventListener("click", () => {
  menu.setAttribute("aria-expanded", String(nav.classList.toggle("open")));
});
document.querySelector("form").addEventListener("submit", (event) => {
  event.preventDefault();
  const email = document.getElementById("email");
  const ok = email.checkValidity() && email.value !== "";
  email.setAttribute("aria-invalid", String(!ok));
  document.getElementById("email-error").textContent = ok ? "" : "Enter an email address so we can confirm your slot.";
});
